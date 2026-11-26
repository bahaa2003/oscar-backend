'use strict';

const { User } = require('../modules/users/user.model');
const { Order, ORDER_STATUS } = require('../modules/orders/order.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { DepositRequest } = require('../modules/deposits/deposit.model');
const adminWallet = require('../modules/admin/admin.wallet.service');
const deposits = require('../modules/deposits/deposit.service');
const orders = require('../modules/orders/order.service');
const {
    connectTestDB, disconnectTestDB, clearCollections,
    createCustomerWithGroup, createAdmin, createProduct,
} = require('./testHelpers');

beforeAll(connectTestDB);
afterAll(disconnectTestDB);
beforeEach(clearCollections);

test('admin debit counts only newly drawn credit on an already negative wallet', async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: -20, creditLimit: 100, creditUsed: 20 });
    const admin = await createAdmin();
    await adminWallet.deductFunds(customer._id, 10, 'Audit debit', admin._id, 'audit-admin-debit');
    const updated = await User.findById(customer._id);
    expect(updated.walletBalance).toBe(-30);
    expect(updated.creditUsed).toBe(30);
    expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'DEBIT' })).toBe(1);
});

test('deposit approval treats an explicit null wallet lock as unlocked', async () => {
    const { customer } = await createCustomerWithGroup({ walletBalance: 100, activeWalletOperation: null });
    const admin = await createAdmin();
    const deposit = await DepositRequest.create({
        userId: customer._id, paymentMethodId: 'bank-transfer', requestedAmount: 10,
        currency: 'USD', exchangeRate: 1, amountUsd: 10, receiptImage: 'uploads/deposits/test.jpg',
    });
    await deposits.approveDeposit(deposit._id, admin._id);
    expect((await User.findById(customer._id)).walletBalance).toBe(110);
    expect((await DepositRequest.findById(deposit._id)).status).toBe('APPROVED');
    await expect(deposits.approveDeposit(deposit._id, admin._id)).rejects.toMatchObject({ code: 'DEPOSIT_ALREADY_APPROVED' });
    expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'CREDIT' })).toBe(1);
});

const refundFixture = async (status) => {
    const { customer, group } = await createCustomerWithGroup({ walletBalance: 0 });
    const product = await createProduct();
    const order = await Order.create({
        userId: customer._id, productId: product._id, quantity: 10, unitPrice: '10', totalPrice: '100',
        basePriceSnapshot: '10', markupPercentageSnapshot: 0, finalPriceCharged: '10',
        groupIdSnapshot: group._id, walletDeducted: 100, chargedAmount: 100, currency: 'USD', status,
    });
    return { customer, order };
};

test.each([0, -1, 11, 'invalid', 2.5])('PARTIAL with invalid remains %p never becomes a full refund', async (remains) => {
    const { customer, order } = await refundFixture(ORDER_STATUS.PARTIAL);
    await expect(orders.processOrderRefund(order._id, remains)).rejects.toMatchObject({ code: 'INVALID_REFUND_QUANTITY' });
    expect((await User.findById(customer._id)).walletBalance).toBe(0);
    expect((await Order.findById(order._id)).refunded).toBe(false);
    expect(await WalletTransaction.countDocuments({ userId: customer._id })).toBe(0);
});

test('valid partial refund and its duplicate guard keep their existing behavior', async () => {
    const { customer, order } = await refundFixture(ORDER_STATUS.PARTIAL);
    await orders.processOrderRefund(order._id, 4);
    expect((await User.findById(customer._id)).walletBalance).toBe(40);
    await expect(orders.processOrderRefund(order._id, 4)).rejects.toMatchObject({ code: 'ALREADY_REFUNDED' });
    expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' })).toBe(1);
});

test('canceled order still accepts zero remains as a full refund', async () => {
    const { customer, order } = await refundFixture(ORDER_STATUS.CANCELED);
    await orders.processOrderRefund(order._id, 0);
    expect((await User.findById(customer._id)).walletBalance).toBe(100);
});

test('provider partial response without remains cannot credit a full refund', async () => {
    const { customer, order } = await refundFixture(ORDER_STATUS.PROCESSING);
    const { processOrderStatusResult } = require('../modules/orders/orderFulfillment.service');
    await processOrderStatusResult(order, { providerStatus: 'partial', rawResponse: {} });
    const updated = await Order.findById(order._id);
    expect(updated.status).toBe(ORDER_STATUS.PARTIAL);
    expect(updated.refunded).toBe(false);
    expect((await User.findById(customer._id)).walletBalance).toBe(0);
    expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' })).toBe(0);
});
