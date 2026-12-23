'use strict';

/**
 * securityWave4.unit.test.js
 *
 * Regression tests for Wave 4 (Backend Low WPT-11..WPT-17):
 *   - WPT-12: Provider adapter selection fails closed in production
 *   - WPT-13: WhatsApp field sanitization strips newlines & markdown injection
 *   - WPT-15: Order field max-length and aggregate payload size limits
 *   - WPT-17: OTP HMAC secret is separated from raw JWT_SECRET
 */

const { getProviderAdapter, getAdapter } = require('../modules/providers/adapters/adapter.factory');
const { sanitizeWhatsAppField } = require('../modules/whatsapp/whatsapp.service');
const { validateOrderFields, validateFallbackCustomerInput } = require('../modules/orders/orderFields.validator');
const config = require('../config/config');

describe('WPT-12 — Fail-Closed Provider Selection in Production', () => {
    const originalEnv = process.env.NODE_ENV;

    afterEach(() => {
        process.env.NODE_ENV = originalEnv;
    });

    test('throws UNSUPPORTED_PROVIDER for unknown slug when NODE_ENV=production', () => {
        process.env.NODE_ENV = 'production';
        expect(() => getProviderAdapter({ slug: 'unknown-provider', name: 'Unknown' }))
            .toThrow(/UNSUPPORTED_PROVIDER/i);
        expect(() => getAdapter({ slug: 'unknown-provider', name: 'Unknown' }))
            .toThrow(/UNSUPPORTED_PROVIDER/i);
    });
});

describe('WPT-13 — WhatsApp Message Injection Sanitization', () => {
    test('strips newlines, control chars, markdown tokens, and caps length', () => {
        const malicious = 'User\n*FAKE ADMIN ALERT*\r\n_click_ `here` ~now~' + 'A'.repeat(200);
        const sanitized = sanitizeWhatsAppField(malicious, 80);
        expect(sanitized).not.toMatch(/[\r\n*_~`]/);
        expect(sanitized.length).toBeLessThanOrEqual(80);
    });
});

describe('WPT-15 — Order Field Length & Aggregate Payload Limits', () => {
    test('rejects TEXT order field exceeding 256 characters', () => {
        const fields = [{ key: 'player_id', label: 'Player ID', type: 'text', required: true, isActive: true }];
        expect(() => validateOrderFields(fields, { player_id: 'x'.repeat(300) }))
            .toThrow(/must not exceed 256 characters/i);
    });

    test('rejects oversized fallback customer payload exceeding 4096 bytes', () => {
        expect(() => validateFallbackCustomerInput({ notes: 'a'.repeat(5000) }))
            .toThrow(/exceeds maximum allowed size/i);
    });
});

describe('WPT-17 — OTP HMAC Secret Separation', () => {
    test('config.security.otpHmacSecret is distinct from raw config.jwt.secret', () => {
        expect(config.security.otpHmacSecret).toBeTruthy();
        expect(config.security.otpHmacSecret).not.toBe(config.jwt.secret);
    });
});
