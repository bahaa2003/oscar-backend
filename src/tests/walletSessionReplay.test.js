'use strict';

const mongoose = require('mongoose');
const { User } = require('../modules/users/user.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { WalletOperation } = require('../modules/wallet/walletOperation.model');
const { AuditOutbox } = require('../modules/audit/auditOutbox.model');
const wallet = require('../modules/wallet/wallet.service');
const operations = require('../modules/wallet/walletOperation.service');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomerWithGroup } = require('./testHelpers');

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(clearCollections);

const inTransaction = async (fn) => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
        const result = await fn(session);
        await session.commitTransaction();
        return result;
    } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        throw error;
    } finally {
        await session.endSession();
    }
};
const fixture = async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: 1000.01, creditLimit: 3000, creditUsed: 0, currency: 'EGP' });
    const input = { userId: customer._id, amount: 1151.17, reference: new mongoose.Types.ObjectId() };
    return { customer, input, key: `wallet:debit:${input.reference}` };
};

test('replaying a session debit before Outbox delivery does not double-charge or change snapshots', async () => {
    const { customer, input, key } = await fixture();
    const first = await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    const pending = await WalletOperation.findOne({ idempotencyKey: key });
    expect(pending.status).toBe('OUTBOX_RECORDED');
    const replay = await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    const user = await User.findById(customer._id);
    expect(user.walletBalance).toBeCloseTo(-151.16, 2);
    expect(user.creditUsed).toBeCloseTo(151.16, 2);
    expect(String(replay.transaction._id)).toBe(String(first.transaction._id));
    expect(await WalletTransaction.countDocuments({ idempotencyKey: key })).toBe(1);
    const after = await WalletOperation.findOne({ idempotencyKey: key });
    expect(after.balanceBefore).toBe(pending.balanceBefore);
    expect(after.balanceAfter).toBe(pending.balanceAfter);
    expect(after.status).toBe('OUTBOX_RECORDED');
});

test('replaying a session refund before recovery credits only once', async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: -100, creditUsed: 100 });
    const input = { userId: customer._id, walletDeducted: 100, creditUsedAmount: 100, reference: new mongoose.Types.ObjectId() };
    await inTransaction(session => wallet.refundWalletAtomic({ ...input, session }));
    await inTransaction(session => wallet.refundWalletAtomic({ ...input, session }));
    const user = await User.findById(customer._id);
    expect(user.walletBalance).toBe(0);
    expect(user.creditUsed).toBe(0);
    expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' })).toBe(1);
});

test.each(['LEDGER_RECORDED', 'OUTBOX_RECORDED', 'COMPLETED'])('valid persisted %s operation replays without financial writes', async (status) => {
    const { customer, input, key } = await fixture();
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    await WalletOperation.updateOne({ idempotencyKey: key }, { $set: { status } });
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    expect((await User.findById(customer._id)).walletBalance).toBeCloseTo(-151.16, 2);
    expect(await WalletTransaction.countDocuments({ idempotencyKey: key })).toBe(1);
});

test('missing persisted ledger fails closed instead of applying a second debit or inventing history', async () => {
    const { customer, input, key } = await fixture();
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    await WalletTransaction.deleteMany({ idempotencyKey: key });
    await expect(inTransaction(session => wallet.debitWalletAtomic({ ...input, session }))).rejects.toMatchObject({ code: 'WALLET_OPERATION_LEDGER_MISMATCH' });
    expect((await User.findById(customer._id)).walletBalance).toBeCloseTo(-151.16, 2);
    expect(await WalletTransaction.countDocuments({ idempotencyKey: key })).toBe(0);
});

test('mismatched old snapshots require review and remain untouched', async () => {
    const { customer, input, key } = await fixture();
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    await WalletOperation.updateOne({ idempotencyKey: key }, { $set: { balanceBefore: 999 } });
    await expect(inTransaction(session => wallet.debitWalletAtomic({ ...input, session }))).rejects.toMatchObject({ code: 'WALLET_OPERATION_LEDGER_MISMATCH' });
    expect((await User.findById(customer._id)).walletBalance).toBeCloseTo(-151.16, 2);
    expect((await WalletOperation.findOne({ idempotencyKey: key })).balanceBefore).toBe(999);
    expect((await WalletTransaction.findOne({ idempotencyKey: key })).balanceBefore).toBe(1000.01);
});

test('APPLIED checkpoint requires recovery before session replay', async () => {
    const { customer, input, key } = await fixture();
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    await WalletOperation.updateOne({ idempotencyKey: key }, { $set: { status: 'APPLIED' } });
    await expect(inTransaction(session => wallet.debitWalletAtomic({ ...input, session }))).rejects.toMatchObject({ code: 'WALLET_OPERATION_PENDING' });
    expect((await User.findById(customer._id)).walletBalance).toBeCloseTo(-151.16, 2);
});

test('Outbox recovery after replay delivers one event and preserves the original debit', async () => {
    const { customer, input, key } = await fixture();
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    await inTransaction(session => wallet.debitWalletAtomic({ ...input, session }));
    const result = await operations.recoverPendingWalletOperations();
    expect(result.failed).toBe(0);
    expect((await WalletOperation.findOne({ idempotencyKey: key })).status).toBe('COMPLETED');
    expect(await AuditOutbox.countDocuments({ eventId: `${key}:audit:WALLET_DEBIT`, status: 'DELIVERED' })).toBe(1);
    expect((await User.findById(customer._id)).walletBalance).toBeCloseTo(-151.16, 2);
});

test('ledger-free currency conversion can replay after the first conversion committed', async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: 100, currency: 'EGP' });
    const input = { userId: customer._id, idempotencyKey: `conversion:${customer._id}`, operationType: 'CURRENCY_CONVERSION', transactionType: 'CREDIT',
        amount: 98, delta: -98, targetBalance: 2, expectedBalance: 100, currency: 'EGP', targetCurrency: 'USD', ledgerRequired: false, eventType: 'WALLET_CURRENCY_CONVERSION' };
    await inTransaction(session => operations.executeWalletOperation({ ...input, session }));
    await inTransaction(session => operations.executeWalletOperation({ ...input, session }));
    const user = await User.findById(customer._id);
    expect(user.walletBalance).toBe(2);
    expect(user.currency).toBe('USD');
    expect(await WalletTransaction.countDocuments({ userId: customer._id })).toBe(0);
});

test('insufficient-funds error reports the amount used by the existing debit guard', async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: -1302.33, creditLimit: 3000, creditUsed: 1302.33, currency: 'EGP' });
    await expect(wallet.debitWalletAtomic({ userId: customer._id, amount: 2000, reference: new mongoose.Types.ObjectId() }))
        .rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS', available: 1697.67, required: 2000 });
    const user = await User.findById(customer._id);
    expect(user.walletBalance).toBe(-1302.33);
    expect(user.creditUsed).toBe(1302.33);
    expect(user.availableBalance).toBe(1697.67);
});
