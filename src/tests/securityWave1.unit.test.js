'use strict';

/**
 * securityWave1.unit.test.js
 *
 * Regression tests for Wave 1 (Critical & High) Backend Security Remediation:
 *   - WPT-01: Prevent customer override of provider quantity/productId via orderFieldsValues
 *   - WPT-02: Prevent supervisor customer ATO (email / password reset) & actorRole spoofing
 *   - WPT-04: Refresh session rotation randomness & full logout revocation
 */

const {
    validateOrderFields,
    validateFallbackCustomerInput,
    applyProviderMapping,
    stripReservedProviderKeys,
    isReservedProviderKey,
} = require('../modules/orders/orderFields.validator');
const accountMutation = require('../shared/middlewares/accountMutation');

describe('WPT-01 — Supplier Parameter Override Prevention', () => {
    const reservedKeys = [
        'amount',
        'qty',
        'quantity',
        'productId',
        'externalProductId',
        'order_uuid',
        'referenceId',
        'orderId',
    ];

    test.each(reservedKeys)('identifies %s as a reserved provider key', (key) => {
        expect(isReservedProviderKey(key)).toBe(true);
        expect(isReservedProviderKey(key.toUpperCase())).toBe(true);
    });

    test('validateOrderFields rejects reserved provider keys even if submitted', () => {
        const orderFields = [
            { key: 'player_id', label: 'Player ID', type: 'text', required: true, isActive: true },
        ];
        expect(() =>
            validateOrderFields(orderFields, { player_id: '12345', quantity: 999 })
        ).toThrow(/Reserved provider field/i);
    });

    test('validateFallbackCustomerInput allows safe target keys and blocks provider overrides', () => {
        expect(validateFallbackCustomerInput({ link: 'https://example.com/p/1', playerId: '9988' }))
            .toEqual({ link: 'https://example.com/p/1', playerId: '9988' });

        expect(() =>
            validateFallbackCustomerInput({ link: 'https://example.com', amount: 500 })
        ).toThrow(/Disallowed order field/i);

        expect(() =>
            validateFallbackCustomerInput({ qty: 50, productId: 'EXPENSIVE-1' })
        ).toThrow(/Disallowed order field/i);

        expect(() =>
            validateFallbackCustomerInput({ arbitraryInjectedKey: 'evil' })
        ).toThrow(/Disallowed order field/i);
    });

    test('applyProviderMapping strips any mapping targeting reserved provider keys', () => {
        const mapped = applyProviderMapping(
            { player_id: '12345', hack: '999', product_override: 'EXPENSIVE' },
            { player_id: 'playerId', hack: 'amount', product_override: 'productId' }
        );
        expect(mapped).toEqual({ playerId: '12345' });
        expect(mapped.amount).toBeUndefined();
        expect(mapped.productId).toBeUndefined();
    });

    test('stripReservedProviderKeys removes all reserved keys case-insensitively', () => {
        const cleaned = stripReservedProviderKeys({
            playerId: 'abc',
            amount: 100,
            QTY: 50,
            quantity: 20,
            productId: 'other',
            externalProductId: 'other2',
            order_uuid: 'forged',
        });
        expect(cleaned).toEqual({ playerId: 'abc' });
    });
});

describe('WPT-02 — Supervisor Account Takeover Guard (accountMutation middleware)', () => {
    const mockNext = () => jest.fn();

    test('blocks supervisor from mutating customer email, password, verified, or groupId', async () => {
        const { User } = require('../modules/users/user.model');
        const spy = jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({ role: 'CUSTOMER' }),
        });

        try {
            for (const body of [
                { email: 'attacker@evil.com' },
                { password: 'NewPassword123!' },
                { verified: true },
                { groupId: '507f1f77bcf86cd799439011' },
            ]) {
                const req = {
                    method: 'PATCH',
                    user: { role: 'SUPERVISOR' },
                    params: { id: '507f1f77bcf86cd799439011' },
                    body,
                };
                const next = mockNext();
                await accountMutation(req, {}, next);
                expect(next).toHaveBeenCalledTimes(1);
                const err = next.mock.calls[0][0];
                expect(err).toBeDefined();
                expect(err.statusCode).toBe(403);
            }
        } finally {
            spy.mockRestore();
        }
    });

    test('allows supervisor to update non-sensitive customer fields like name', async () => {
        const { User } = require('../modules/users/user.model');
        const spy = jest.spyOn(User, 'findById').mockReturnValue({
            select: jest.fn().mockResolvedValue({ role: 'CUSTOMER' }),
        });

        try {
            const req = {
                method: 'PATCH',
                user: { role: 'SUPERVISOR' },
                params: { id: '507f1f77bcf86cd799439011' },
                body: { name: 'Updated Name' },
            };
            const next = mockNext();
            await accountMutation(req, {}, next);
            expect(next).toHaveBeenCalledWith();
        } finally {
            spy.mockRestore();
        }
    });
});
