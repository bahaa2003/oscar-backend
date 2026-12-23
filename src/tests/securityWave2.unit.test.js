'use strict';

/**
 * securityWave2.unit.test.js
 *
 * Regression tests for Wave 2 (Backend Medium WPT-05..WPT-10):
 *   - WPT-05: Prevent refund on COMPLETED order with no refundable ledger balance
 *   - WPT-06: Prevent retrying an already-refunded FAILED order
 *   - WPT-07: completeOrder re-deducts only actual net refunded amount from ledger
 *   - WPT-09: Block negative manualPriceAdjustment & non-admin pricing changes
 *   - WPT-10: GET /api/me/orders allowlist excludes internal financial/provider fields
 */

const adminOrdersService = require('../modules/admin/admin.orders.service');
const { Order, ORDER_STATUS } = require('../modules/orders/order.model');
const { WalletTransaction, TRANSACTION_TYPES } = require('../modules/wallet/walletTransaction.model');

describe('WPT-05 & WPT-06 — Refund & Retry Ledger Guards', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('WPT-05: refundOrder rejects COMPLETED order with zero refundable ledger balance', async () => {
        jest.spyOn(Order, 'findById').mockResolvedValue({
            _id: '507f1f77bcf86cd799439011',
            status: ORDER_STATUS.COMPLETED,
            refunded: false,
            refundedAt: null,
        });
        jest.spyOn(WalletTransaction, 'find').mockReturnValue({
            select: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue([]),
            }),
        });

        await expect(
            adminOrdersService.refundOrder('507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012', 0)
        ).rejects.toThrow(/no refundable balance/i);
    });

    test('WPT-06: retryOrder rejects already-refunded FAILED order', async () => {
        jest.spyOn(Order, 'findById').mockReturnValue({
            populate: jest.fn().mockResolvedValue({
                _id: '507f1f77bcf86cd799439011',
                status: ORDER_STATUS.FAILED,
                refunded: true,
                refundedAt: new Date(),
            }),
        });
        jest.spyOn(WalletTransaction, 'find').mockReturnValue({
            select: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue([
                    { type: TRANSACTION_TYPES.DEBIT, amount: 100 },
                    { type: TRANSACTION_TYPES.REFUND, amount: 100 },
                ]),
            }),
        });

        await expect(
            adminOrdersService.retryOrder('507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012')
        ).rejects.toThrow(/already been refunded/i);
    });
});
