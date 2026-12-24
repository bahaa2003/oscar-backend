'use strict';

const { Router } = require('express');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess } = require('../../shared/utils/apiResponse');
const service = require('./theme.service');

const router = Router();
// Consumers may only read the published platform appearance.
router.get('/published', catchAsync(async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return sendSuccess(res, await service.published());
}));
// Seasonal decorations: the same for every visitor, safe to cache briefly.
router.get('/seasonal', catchAsync(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    sendSuccess(res, await require('./seasonal.service').getPublic());
}));

module.exports = router;
