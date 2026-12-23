'use strict';
const { BusinessRuleError, AuthorizationError }=require('../errors/AppError');
const amountLimit=()=>{
    const limit=Number(process.env.MAX_DEPOSIT_USD || 10000);
    if(!Number.isFinite(limit)||limit<=0)throw new Error('MAX_DEPOSIT_USD must be positive.');
    return limit;
};
const checkAmount=async(amount,currency)=>{
    const value=Number(amount),rate=Number(await require('../../services/currencyConverter.service').getConversionRate(currency));
    if(!Number.isFinite(value)||value<=0||!Number.isFinite(rate)||rate<=0||value/rate>amountLimit())throw new BusinessRuleError('Deposit exceeds the permitted amount.', 'DEPOSIT_LIMIT_EXCEEDED');
};
const checkReviewer=async(actorId,existing,overrides)=>{
    // Only the server's HMAC-verified SMS reconciliation worker may use this sentinel actor,
    // and only when VODAFONE_SMS_AUTO_APPROVE=true AND a matching parsed PaymentEvent exists.
    if(String(actorId)==='000000000000000000000001' && overrides.reviewSource==='VODAFONE_SMS_AUTO' && overrides.paymentEventId){
        const config=require('../../config/config');
        if(!config.vodafoneSmsBridge?.enabled || !config.vodafoneSmsBridge?.autoApprove){
            throw new AuthorizationError('Automatic Vodafone Cash SMS approval is disabled.');
        }
        const {PaymentEvent, PAYMENT_EVENT_PARSE_STATUS, PAYMENT_EVENT_MATCH_STATUS}=require('../../modules/paymentEvents/paymentEvent.model');
        const verifiedEvent=await PaymentEvent.findOne({
            _id: overrides.paymentEventId,
            parseStatus: PAYMENT_EVENT_PARSE_STATUS.PARSED,
            matchStatus: PAYMENT_EVENT_MATCH_STATUS.MATCHED,
            matchedDepositId: existing._id,
        }).select('_id').lean();
        if(!verifiedEvent){
            throw new AuthorizationError('Verified matching PaymentEvent is required for automatic approval.');
        }
        return;
    }
    const {User}=require('../../modules/users/user.model');
    const actor=await User.findById(actorId).select('role status deletedAt');
    if(!actor||actor.role!=='ADMIN'||actor.status!=='ACTIVE'||actor.deletedAt)throw new AuthorizationError('Financial approval requires an active administrator.');
};
module.exports={checkAmount,checkReviewer};
