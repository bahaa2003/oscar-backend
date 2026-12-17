'use strict';

const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const config = require('../../config/config');
const session = require('./sessionControl');
const { AuthenticationError } = require('../errors/AppError');

const TTL = 30 * 24 * 60 * 60 * 1000;

const schema = new mongoose.Schema({
    tokenHash: { type: String, required: true, unique: true },
    previousTokenHash: { type: String, index: true },
    previousValidUntil: Date,
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        index: true
    },
    sessionVersion: { type: String, required: true },
    expiresAt: { type: Date, required: true, expires: 0 }
}, { timestamps: true });

const RefreshSession = mongoose.models.CustomerRefreshSession ||
    mongoose.model('CustomerRefreshSession', schema);

const digest = token =>
    crypto.createHash('sha256').update(token).digest('hex');

const randomToken = () =>
    crypto.randomBytes(48).toString('hex');

const deriveNextToken = raw =>
    crypto.createHmac('sha384', config.jwt.secret)
        .update('oscar-refresh-rotation-v1:' + raw)
        .digest('hex');

const validToken = token =>
    typeof token === 'string' && /^[a-f0-9]{96}$/.test(token);

const invalid = () =>
    new AuthenticationError('Refresh session is invalid or expired.');

const create = async accessToken => {
    const decoded = jwt.verify(accessToken, config.jwt.secret, {
        algorithms: ['HS256']
    });

    const { User } = require('../../modules/users/user.model');
    const user = await User.findById(decoded.id);

    session.validate(decoded, user);

    if (user.role !== 'CUSTOMER') return null;

    if (!user.isTwoFactorEnabled) throw invalid();

    const refreshToken = randomToken();

    await RefreshSession.create({
        tokenHash: digest(refreshToken),
        userId: user._id,
        sessionVersion: decoded.sv,
        expiresAt: new Date(Date.now() + TTL)
    });

    return refreshToken;
};

const refresh = async raw => {
    if (!validToken(raw)) throw invalid();

    const rawHash = digest(raw);
    const record = await RefreshSession.findOne({
        expiresAt: { $gt: new Date() },
        $or: [
            { tokenHash: rawHash },
            {
                previousTokenHash: rawHash,
                previousValidUntil: { $gt: new Date() }
            }
        ]
    });

    if (!record || record.expiresAt <= new Date()) throw invalid();

    const { User } = require('../../modules/users/user.model');
    const user = await User.findById(record.userId);

    if (!user || user.role !== 'CUSTOMER' ||
        user.status !== 'ACTIVE' ||
        user.deletedAt || user.blockedAt ||
        !user.isTwoFactorEnabled ||
        String(user.sessionVersion || '0') !== record.sessionVersion) {
        throw invalid();
    }

    const token = await session.issue(user._id, {}, true);

    const decoded = jwt.verify(token, config.jwt.secret, {
        algorithms: ['HS256']
    });

    if (decoded.sv !== record.sessionVersion ||
        decoded.role !== 'CUSTOMER') throw invalid();

    const refreshToken = deriveNextToken(raw);
    const nextHash = digest(refreshToken);

    if (record.tokenHash !== rawHash) {
        if (record.tokenHash !== nextHash) throw invalid();
        return { token, refreshToken };
    }

    const rotated = await RefreshSession.findOneAndUpdate({
        _id: record._id,
        tokenHash: rawHash,
        sessionVersion: record.sessionVersion,
        expiresAt: { $gt: new Date() }
    }, {
        $set: {
            tokenHash: nextHash,
            previousTokenHash: rawHash,
            previousValidUntil: new Date(Date.now() + 120000)
        }
    }, { new: true });

    if (!rotated) {
        const recovered = await RefreshSession.findOne({
            _id: record._id,
            tokenHash: nextHash,
            previousTokenHash: rawHash,
            previousValidUntil: { $gt: new Date() },
            expiresAt: { $gt: new Date() }
        });

        if (!recovered) throw invalid();
    }

    return { token, refreshToken };
};

const revoke = async raw => {
    if (validToken(raw)) {
        await RefreshSession.deleteOne({
            $or: [
                { tokenHash: digest(raw) },
                {
                    previousTokenHash: digest(raw),
                    previousValidUntil: { $gt: new Date() }
                }
            ]
        });
    }
};

module.exports = { create, refresh, revoke };
