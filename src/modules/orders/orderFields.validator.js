'use strict';

/**
 * orderFields.validator.js
 *
 * Pure utility — no DB access.
 *
 * Validates a customer-supplied `orderFieldsValues` map against a product's
 * `orderFields` definition, and returns the immutable snapshot to persist on
 * the Order document.
 *
 * Rules enforced:
 *   1. Unknown keys (not in product.orderFields) → rejected
 *   2. Required active fields with missing / blank values → rejected
 *   3. Type coercion / validation per field type:
 *        text     → string (non-empty)
 *        textarea → string (non-empty)
 *        number   → numeric (coerced via parseFloat), optional min/max bounds
 *        url      → string matching URL format (requires http/https)
 *        select   → must be one of field.options
 *   4. Inactive fields are completely ignored (skipped for both validation and snapshot)
 *
 * @module orderFields.validator
 */

const { BusinessRuleError } = require('../../shared/errors/AppError');

/** Field types recognised by the platform. */
const FIELD_TYPES = Object.freeze({
    TEXT: 'text',
    TEXTAREA: 'textarea',
    NUMBER: 'number',
    SELECT: 'select',
    URL: 'url',
    // Future-ready (accepted without special backend validation for now)
    EMAIL: 'email',
    TEL: 'tel',
    DATE: 'date',
});

// Loose but practical URL regex: requires http(s):// prefix.
const URL_REGEX = /^https?:\/\/.+\..+/i;

/**
 * Provider-controlled parameter keys that customers and product field mappings
 * must NEVER be allowed to supply or overwrite.
 */
const RESERVED_PROVIDER_KEYS = Object.freeze(new Set([
    'amount',
    'qty',
    'quantity',
    'productid',
    'externalproductid',
    'order_uuid',
    'orderuuid',
    'referenceid',
    'orderid',
    '__proto__',
    'constructor',
    'prototype',
]));

/**
 * Explicit allowlist of customer target keys accepted ONLY when a product
 * defines neither `orderFields` nor `dynamicFields` (e.g. legacy SMM links).
 * Prevents raw customer passthrough from injecting arbitrary/provider keys.
 */
const FALLBACK_ALLOWED_CUSTOMER_KEYS = Object.freeze(new Set([
    'link',
    'url',
    'target',
    'playerid',
    'player_id',
    'player',
    'uid',
    'userid',
    'user_id',
    'username',
    'account',
    'email',
    'phone',
    'server',
    'server_id',
    'zone_id',
    'zoneid',
    'region',
    'notes',
]));

const isReservedProviderKey = (key) => {
    const normalized = String(key || '').trim().toLowerCase();
    return RESERVED_PROVIDER_KEYS.has(normalized);
};

/**
 * Sanitize customer input for products that have no formal `orderFields` or
 * `dynamicFields` schema. Rejects reserved provider keys and any key outside
 * the explicit safe allowlist.
 */
// WPT-15: Per-type max lengths & aggregate payload limits for order fields
const FIELD_MAX_LENGTHS = Object.freeze({
    [FIELD_TYPES.TEXT]: 256,
    [FIELD_TYPES.TEXTAREA]: 1000,
    [FIELD_TYPES.URL]: 500,
    [FIELD_TYPES.EMAIL]: 254,
    [FIELD_TYPES.TEL]: 32,
    [FIELD_TYPES.DATE]: 64,
});
const MAX_ORDER_FIELDS_KEYS = 20;
const MAX_ORDER_FIELDS_TOTAL_BYTES = 4096;

const assertPayloadWithinBounds = (obj) => {
    const keys = Object.keys(obj || {});
    if (keys.length > MAX_ORDER_FIELDS_KEYS) {
        throw new BusinessRuleError(
            `Too many order fields submitted (max ${MAX_ORDER_FIELDS_KEYS}).`,
            'INVALID_ORDER_FIELDS'
        );
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(obj || {}), 'utf8');
    if (serializedBytes > MAX_ORDER_FIELDS_TOTAL_BYTES) {
        throw new BusinessRuleError(
            `Order fields payload exceeds maximum allowed size (${MAX_ORDER_FIELDS_TOTAL_BYTES} bytes).`,
            'INVALID_ORDER_FIELDS'
        );
    }
};

const validateFallbackCustomerInput = (submitted = {}) => {
    if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) {
        return {};
    }
    assertPayloadWithinBounds(submitted);

    const sanitized = {};
    const disallowedKeys = [];

    for (const [key, value] of Object.entries(submitted)) {
        const normalizedKey = String(key || '').trim().toLowerCase();
        if (isReservedProviderKey(key) || !FALLBACK_ALLOWED_CUSTOMER_KEYS.has(normalizedKey)) {
            disallowedKeys.push(key);
            continue;
        }
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'object') {
            disallowedKeys.push(key);
            continue;
        }
        const trimmed = typeof value === 'string' ? value.trim() : value;
        if (typeof trimmed === 'string' && trimmed.length > 500) {
            throw new BusinessRuleError(
                `Order field '${key}' exceeds maximum length of 500 characters.`,
                'INVALID_ORDER_FIELDS'
            );
        }
        sanitized[key] = trimmed;
    }

    if (disallowedKeys.length > 0) {
        throw new BusinessRuleError(
            `Disallowed order field(s): ${disallowedKeys.map((k) => `'${k}'`).join(', ')}.`,
            'INVALID_ORDER_FIELDS'
        );
    }

    return sanitized;
};

/**
 * Strip any reserved provider keys from a mapped customer payload before
 * passing it to a provider adapter.
 */
const stripReservedProviderKeys = (payload = {}) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const clean = {};
    for (const [key, value] of Object.entries(payload)) {
        if (isReservedProviderKey(key)) continue;
        clean[key] = value;
    }
    return clean;
};

/**
 * validateOrderFields(orderFields, orderFieldsValues)
 *
 * @param {Array}  orderFields        - product.orderFields (already filtered from DB)
 * @param {Object} orderFieldsValues  - customer-supplied key→value map (may be undefined/null)
 *
 * @returns {{
 *   values: Object,
 *   fieldsSnapshot: Array<{ key, label, type, options? }>
 * }}
 *
 * @throws {BusinessRuleError} with code 'INVALID_ORDER_FIELDS' on any violation
 */
const validateOrderFields = (orderFields = [], orderFieldsValues = {}) => {
    // Normalise input: treat missing body field as empty object
    const submitted = (orderFieldsValues && typeof orderFieldsValues === 'object')
        ? orderFieldsValues
        : {};
    assertPayloadWithinBounds(submitted);

    // Active fields only — inactive fields are invisible to customers
    const activeFields = orderFields.filter((f) => f.isActive !== false);

    // ── Build a lookup for fast access ───────────────────────────────────────
    const fieldByKey = new Map(activeFields.map((f) => [f.key, f]));

    // ── 1. Reject reserved & unknown keys ─────────────────────────────────────
    const reservedSubmitted = Object.keys(submitted).filter((k) => isReservedProviderKey(k));
    if (reservedSubmitted.length > 0) {
        throw new BusinessRuleError(
            `Reserved provider field(s) are not permitted: ${reservedSubmitted.map((k) => `'${k}'`).join(', ')}.`,
            'INVALID_ORDER_FIELDS'
        );
    }

    const allowedKeys = new Set(fieldByKey.keys());
    const unknownKeys = Object.keys(submitted).filter((k) => !allowedKeys.has(k));
    if (unknownKeys.length > 0) {
        throw new BusinessRuleError(
            `Unknown order field(s): ${unknownKeys.map((k) => `'${k}'`).join(', ')}.`,
            'INVALID_ORDER_FIELDS'
        );
    }

    const validatedValues = {};
    const errors = [];

    for (const field of activeFields) {
        const { key, label, type, required, options, min, max } = field;
        const raw = submitted[key];

        // ── 2. Required check ─────────────────────────────────────────────────
        const isMissing = raw === undefined || raw === null || raw === '';
        if (required && isMissing) {
            errors.push(`'${label}' is required.`);
            continue;
        }

        // Optional field that was simply not supplied — skip validation
        if (isMissing) continue;

        // ── 3. Type validation ────────────────────────────────────────────────
        switch (type) {
            case FIELD_TYPES.TEXT:
            case FIELD_TYPES.TEXTAREA:
            case FIELD_TYPES.EMAIL:
            case FIELD_TYPES.TEL:
            case FIELD_TYPES.DATE: {
                if (typeof raw !== 'string' || raw.trim() === '') {
                    errors.push(`'${label}' must be a non-empty string.`);
                    continue;
                }
                const trimmedVal = raw.trim();
                const maxLen = FIELD_MAX_LENGTHS[type] || 256;
                if (trimmedVal.length > maxLen) {
                    errors.push(`'${label}' must not exceed ${maxLen} characters.`);
                    continue;
                }
                validatedValues[key] = trimmedVal;
                break;
            }

            case FIELD_TYPES.URL: {
                if (typeof raw !== 'string' || raw.trim() === '') {
                    errors.push(`'${label}' must be a non-empty URL string.`);
                    continue;
                }
                const trimmedUrl = raw.trim();
                if (trimmedUrl.length > FIELD_MAX_LENGTHS[FIELD_TYPES.URL]) {
                    errors.push(`'${label}' must not exceed ${FIELD_MAX_LENGTHS[FIELD_TYPES.URL]} characters.`);
                    continue;
                }
                if (!URL_REGEX.test(trimmedUrl)) {
                    errors.push(`'${label}' must be a valid URL (e.g. https://example.com).`);
                    continue;
                }
                validatedValues[key] = trimmedUrl;
                break;
            }

            case FIELD_TYPES.NUMBER: {
                const num = typeof raw === 'number' ? raw : parseFloat(raw);
                if (isNaN(num)) {
                    errors.push(`'${label}' must be a valid number.`);
                    continue;
                }
                // Enforce min / max bounds when set on the field definition
                if (min !== null && min !== undefined && num < min) {
                    errors.push(`'${label}' must be at least ${min}.`);
                    continue;
                }
                if (max !== null && max !== undefined && num > max) {
                    errors.push(`'${label}' must be at most ${max}.`);
                    continue;
                }
                validatedValues[key] = num;
                break;
            }

            case FIELD_TYPES.SELECT: {
                const opts = Array.isArray(options) ? options : [];
                if (!opts.includes(raw)) {
                    const allowed = opts.length
                        ? opts.map((o) => `'${o}'`).join(', ')
                        : '(none defined)';
                    errors.push(`'${label}' must be one of: ${allowed}.`);
                    continue;
                }
                validatedValues[key] = raw;
                break;
            }

            default: {
                // Unknown type — accept value as-is (forward compatibility)
                validatedValues[key] = raw;
            }
        }
    }

    if (errors.length > 0) {
        throw new BusinessRuleError(
            `Order field validation failed: ${errors.join(' ')}`,
            'INVALID_ORDER_FIELDS'
        );
    }

    // ── 4. Build immutable fields snapshot ───────────────────────────────────
    // Only include fields that are active. The subset stored on the order
    // contains only the data the customer needs to understand their submission.
    const fieldsSnapshot = activeFields.map((f) => {
        const snap = {
            key: f.key,
            label: f.label,
            type: f.type,
        };
        if (f.type === FIELD_TYPES.SELECT && Array.isArray(f.options)) {
            snap.options = f.options;
        }
        if (f.placeholder) snap.placeholder = f.placeholder;
        // Persist min/max in snapshot so historical context is preserved
        if (f.type === FIELD_TYPES.NUMBER) {
            if (f.min !== null && f.min !== undefined) snap.min = f.min;
            if (f.max !== null && f.max !== undefined) snap.max = f.max;
        }
        return snap;
    });

    return { values: validatedValues, fieldsSnapshot };
};

/**
 * applyProviderMapping(values, providerMapping)
 *
 * Translates internal field keys → provider parameter names.
 *
 * Used by the fulfillment engine before calling provider.placeOrder().
 * Keys not present in the mapping are passed through unchanged.
 *
 * @param {Object}           values          - validated customerInput.values
 * @param {Map|Object|null}  providerMapping - product.providerMapping (Mongoose Map or plain obj)
 * @returns {Object} - new object with translated keys; original is never mutated
 *
 * @example
 *   applyProviderMapping({ player_id: '123', server: 'EU' }, { player_id: 'link' })
 *   // → { link: '123', server: 'EU' }
 */
const applyProviderMapping = (values, providerMapping) => {
    if (!values || typeof values !== 'object') return {};
    if (!providerMapping) return stripReservedProviderKeys(values);

    // Support both Mongoose Map (with .get()) and plain objects
    const getMapping = providerMapping instanceof Map
        ? (k) => providerMapping.get(k)
        : (k) => (providerMapping[k]);

    const mapped = {};
    for (const [key, value] of Object.entries(values)) {
        const providerKey = getMapping(key);
        const targetKey = providerKey || key;
        if (isReservedProviderKey(targetKey)) {
            continue;
        }
        mapped[targetKey] = value;
    }
    return mapped;
};

module.exports = {
    validateOrderFields,
    validateFallbackCustomerInput,
    applyProviderMapping,
    stripReservedProviderKeys,
    isReservedProviderKey,
    RESERVED_PROVIDER_KEYS,
    FALLBACK_ALLOWED_CUSTOMER_KEYS,
    FIELD_TYPES,
};
