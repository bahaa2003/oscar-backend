'use strict';

const { BusinessRuleError } = require('../errors/AppError');

const required = (_req, _res, next) => next(new BusinessRuleError(
    'Two-factor authentication is required for every account.',
    'TWO_FACTOR_REQUIRED'
));

module.exports = { request: required, confirm: required };
