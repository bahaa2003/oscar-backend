'use strict';

const { Router } = require('express');
const controller = require('./paymentEvent.controller');
const authenticate = require('../../shared/middlewares/authenticate');
const authorize = require('../../shared/middlewares/authorize');

const router = Router();

// Machine-to-machine Android SMS bridge webhook (HMAC-SHA256 authenticated over rawBody).
router.post('/vodafone-cash', controller.receiveVodafoneCashEvent);

// Admin-only monitoring & manual re-match queue endpoints.
router.get('/admin', authenticate, authorize('ADMIN'), controller.listAdminPaymentEvents);
router.post('/admin/:id/rematch', authenticate, authorize('ADMIN'), controller.rematchAdminPaymentEvent);

module.exports = router;
