'use strict';

/**
 * paymentEvent.unit.test.js
 *
 * Unit tests for Oscar Store Vodafone Cash Automation Bot (TASK 002):
 *   - Arabic Vodafone Cash SMS parsing (including Arabic-Indic numerals & leading zeroes)
 *   - English InstaPay SMS parsing
 *   - Non-payment & malformed SMS classification
 *   - Constant-time HMAC-SHA256 signature verification
 *   - Trusted sender & timestamp validation
 */

const crypto = require('crypto');
const {
    parsePaymentSms,
    normalizePhone,
    normalizeAmount,
    normalizeTransactionId,
    PAYMENT_EVENT_SOURCE_TYPES,
} = require('../modules/paymentEvents/paymentEvent.parser');
const { signatureMatches } = require('../modules/paymentEvents/paymentEvent.controller');
const { isTrustedSmsSender, toSafeSmsDate } = require('../modules/paymentEvents/paymentEvent.service');

describe('TASK 002 — Vodafone Cash SMS Parser', () => {
    test('parses standard Arabic Vodafone Cash transfer SMS and preserves leading zeroes', () => {
        const sms = 'تم استلام مبلغ 250.50 جنيه من رقم 01012345678 رقم العملية: 001234567890 رصيدك الحالي 1500 جنيه';
        const parsed = parsePaymentSms(sms);
        expect(parsed).toEqual({
            sourceType: PAYMENT_EVENT_SOURCE_TYPES.VODAFONE_WALLET,
            parseStatus: 'PARSED',
            amount: '250.50',
            senderPhone: '01012345678',
            transactionId: '001234567890',
        });
    });

    test('normalizes Arabic-Indic digits and +20 country prefix', () => {
        const sms = 'تم استلام مبلغ ١٠٠ جنيه من رقم +201098765432 رقم العملية ٩٨٧٦٥٤٣٢١٠';
        const parsed = parsePaymentSms(sms);
        expect(parsed).toEqual({
            sourceType: PAYMENT_EVENT_SOURCE_TYPES.VODAFONE_WALLET,
            parseStatus: 'PARSED',
            amount: '100.00',
            senderPhone: '01098765432',
            transactionId: '9876543210',
        });
    });

    test('parses English InstaPay notification SMS', () => {
        const sms = 'Received EGP 500.00 from 201122334455 Ref: 123456789012';
        const parsed = parsePaymentSms(sms);
        expect(parsed).toEqual({
            sourceType: PAYMENT_EVENT_SOURCE_TYPES.INSTAPAY,
            parseStatus: 'PARSED',
            amount: '500.00',
            senderPhone: '01122334455',
            transactionId: '123456789012',
        });
    });

    test('ignores promotional / balance-only messages and flags partial malformed payment SMS as FAILED', () => {
        expect(parsePaymentSms('عرض خاص على شحن الباقة')).toEqual({
            sourceType: PAYMENT_EVENT_SOURCE_TYPES.NON_PAYMENT_MESSAGE,
            parseStatus: 'IGNORED',
        });
        expect(parsePaymentSms('تم استلام مبلغ 100 جنيه بدون رقم عملية')).toEqual({
            sourceType: PAYMENT_EVENT_SOURCE_TYPES.UNSUPPORTED_PAYMENT_FORMAT,
            parseStatus: 'FAILED',
        });
    });

    test('validates phone, amount, and transactionId helpers', () => {
        expect(normalizePhone('00201012345678')).toBe('01012345678');
        expect(normalizePhone('12345')).toBeNull();
        expect(normalizeAmount('0')).toBeNull();
        expect(normalizeAmount('12.345')).toBeNull();
        expect(normalizeTransactionId('1234567')).toBeNull();
    });
});

describe('TASK 002 — HMAC Bridge Security & Sender Checks', () => {
    test('signatureMatches verifies valid raw-body HMAC-SHA256 and rejects tampered body', () => {
        const secret = 'test-oscar-vf-secret-32-bytes-minimum';
        const raw = Buffer.from(JSON.stringify({ from: 'VF-Cash', text: 'hello' }), 'utf8');
        const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex');

        expect(signatureMatches(raw, sig, secret)).toBe(true);
        expect(signatureMatches(raw, `sha256=${sig}`, secret)).toBe(true);
        expect(signatureMatches(Buffer.from('{"from":"VF-Cash","text":"tampered"}'), sig, secret)).toBe(false);
        expect(signatureMatches(raw, 'bad-sig', secret)).toBe(false);
    });

    test('isTrustedSmsSender accepts VF-Cash variants only', () => {
        expect(isTrustedSmsSender('VF-Cash')).toBe(true);
        expect(isTrustedSmsSender(' vf cash ')).toBe(true);
        expect(isTrustedSmsSender('+201012345678')).toBe(false);
    });

    test('toSafeSmsDate rejects far-future and invalid timestamps', () => {
        expect(toSafeSmsDate(Date.now() - 1000, 'receivedStamp')).toBeInstanceOf(Date);
        expect(() => toSafeSmsDate(Date.now() + 60 * 60 * 1000, 'receivedStamp')).toThrow(/invalid/i);
        expect(() => toSafeSmsDate(100, 'receivedStamp')).toThrow(/invalid/i);
    });
});
