# Vodafone Cash SMS Bridge — Oscar Store (`TASK 002`)

Webhook endpoint:
```text
${APP_URL}/api/payment-events/vodafone-cash
```

Admin monitoring & re-match endpoints (ADMIN JWT required):
```text
GET  /api/payment-events/admin
POST /api/payment-events/admin/:id/rematch
```

## Required Environment Variables

```env
VODAFONE_SMS_BRIDGE_ENABLED=true
VODAFONE_SMS_HMAC_SECRET=<unique-oscar-only-random-secret>
VODAFONE_SMS_AUTO_APPROVE=false
VODAFONE_SMS_INSTAPAY_AUTO_APPROVE=false
VODAFONE_SMS_DEVICE_ID=oscar-vf-01
VODAFONE_SMS_MAX_EVENT_AGE_MINUTES=1440
```

- Missing `VODAFONE_SMS_HMAC_SECRET` fails closed with HTTP `503`.
- Never place this secret in the frontend or reuse a secret from another project.

## Android Forwarder Contract

The Android forwarder POSTs UTF-8 JSON and signs the **exact raw request body bytes** with HMAC-SHA256:

```text
X-Bridge-Id: oscar-vf-01
X-Signature: <64-char hex HMAC-SHA256>
```

Suggested forwarder regex filter:
```regex
(?i)(تم استلام مبلغ|Received\s+EGP)
```

## Safety & Matching Rules
1. Only `VF-Cash` sender messages are accepted.
2. Dual idempotency indexes on `PaymentEvent`: `(provider, sourceType, transactionId)` + `deliveryFingerprint`.
3. Matching requires a `PENDING` `EGP` Vodafone Cash deposit with exact `transactionId` (string, preserving leading zeroes), exact `Decimal` amount, and compatible `senderPhone`.
4. **Observe Mode (`VODAFONE_SMS_AUTO_APPROVE=false`, default):** links `MATCHED` events for admin review without modifying wallet balances.
5. **Opt-in Auto-Approve (`VODAFONE_SMS_AUTO_APPROVE=true`):** routes strictly through Oscar's existing atomic `depositService.approveDeposit()` + `DepositCreditGuard` + `depositLimits.checkReviewer()` verification.
