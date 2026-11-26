'use strict';

jest.mock('../modules/wallet/walletOperation.service', () => ({
    executeWalletOperation: jest.fn(async (input) => ({ transaction: input })),
    OUTBOX_EVENT: { ADMIN: 'ADMIN_BALANCE_ADJUSTMENT' },
}));
jest.mock('../modules/audit/audit.service', () => ({ createAuditLog: jest.fn() }));

const mongoose = require('mongoose');
const { User } = require('../modules/users/user.model');
const { Order, ORDER_STATUS } = require('../modules/orders/order.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { WalletOperation } = require('../modules/wallet/walletOperation.model');
const { DepositRequest } = require('../modules/deposits/deposit.model');
const { DepositCreditGuard } = require('../modules/deposits/depositCreditGuard.model');
const { executeWalletOperation } = require('../modules/wallet/walletOperation.service');
const adminWallet = require('../modules/admin/admin.wallet.service');
const orders = require('../modules/orders/order.service');
const deposits = require('../modules/deposits/deposit.service');

afterEach(() => jest.restoreAllMocks());

test('a debit of 10 on balance -20 and credit used 20 draws only 10 new credit', async () => {
    jest.spyOn(WalletOperation, 'exists').mockResolvedValue(null);
    const adminId=new mongoose.Types.ObjectId();
    jest.spyOn(User, 'findById').mockImplementation(id => String(id)===String(adminId)
        ? {select:()=>({session:async()=>({role:'ADMIN',status:'ACTIVE'})})}
        : Promise.resolve({ walletBalance: -20, creditLimit: 100, creditUsed: 20, currency: 'USD' }));
    await adminWallet.deductFunds(new mongoose.Types.ObjectId(), 10, 'Audit', adminId, 'unit-debit');
    expect(executeWalletOperation).toHaveBeenCalledWith(expect.objectContaining({ delta: -10, creditUsedAfter: 30 }));
});

test.each([0, -1, 11, 'invalid', 2.5])('partial order with remains %p rejects before persisting a refund', async (remains) => {
    const session = { startTransaction: jest.fn(), commitTransaction: jest.fn(), inTransaction: () => true, abortTransaction: jest.fn(), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    const order = {
        _id: new mongoose.Types.ObjectId(), userId: new mongoose.Types.ObjectId(), status: ORDER_STATUS.PARTIAL,
        quantity: 10, chargedAmount: 100, walletDeducted: 100, refunded: false, save: jest.fn(),
    };
    jest.spyOn(Order, 'findById').mockReturnValue({ session: async () => order });
    jest.spyOn(User, 'findById').mockReturnValue({ select: () => ({ session: async () => ({ currency: 'USD' }) }) });
    await expect(orders.processOrderRefund(order._id, remains)).rejects.toMatchObject({ code: 'INVALID_REFUND_QUANTITY' });
    expect(order.save).not.toHaveBeenCalled();
    expect(executeWalletOperation).not.toHaveBeenCalled();
});

test('deposit reservation allows null while retaining the atomic lock condition', async () => {
    const userId = new mongoose.Types.ObjectId();
    const depositId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const deposit = { _id: depositId, userId, status: 'PENDING', requestedAmount: 10, currency: 'USD', updatedAt: new Date() };
    jest.spyOn(DepositRequest, 'findById').mockResolvedValue(deposit);
    jest.spyOn(User, 'findById').mockImplementation(id=>({select:async()=>String(id)===String(adminId)
        ? {_id:adminId,role:'ADMIN',status:'ACTIVE'}
        : {currency:'USD',activeWalletOperation:null}}));
    jest.spyOn(WalletTransaction.collection, 'indexes').mockResolvedValue([
        { unique: true, key: { idempotencyKey: 1 }, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
    ]);
    jest.spyOn(DepositCreditGuard.collection, 'indexes').mockResolvedValue([
        { unique: true, key: { idempotencyKey: 1 } }, { unique: true, key: { depositId: 1 } },
    ]);
    // Stop immediately at the persistence boundary; never open a DB connection.
    const stopped = new Error('reservation inspected');
    const reserve = jest.spyOn(User, 'findOneAndUpdate').mockRejectedValue(stopped);
    await expect(deposits.approveDeposit(depositId, adminId)).rejects.toBe(stopped);
    expect(reserve.mock.calls[0][0].activeWalletOperation).toBeNull();
});
