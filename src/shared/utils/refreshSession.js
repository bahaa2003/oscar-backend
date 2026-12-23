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

const validToken = token =>
    typeof token === 'string' && /^[a-f0-9]{96}$/.test(token);

const invalid = () =>
    new AuthenticationError('Refresh session is invalid or expired.');

/**
 * Rotate the user's sessionVersion so all issued access tokens are
 * immediately rejected by sessionControl.validate() on subsequent requests.
 */
const rotateUserSessionVersion = async (userId) => {
    if (!userId) return;
    const { User } = require('../../modules/users/user.model');
    await User.updateOne(
        { _id: userId },
        { $set: { sessionVersion: crypto.randomUUID() } }
    );
};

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
    const now = new Date();
    const record = await RefreshSession.findOne({
        expiresAt: { $gt: now },
        $or: [
            { tokenHash: rawHash },
            { previousTokenHash: rawHash },
        ]
    });

    if (!record || record.expiresAt <= now) throw invalid();

    // Reuse detection: if an already-rotated token is replayed, revoke the
    // entire session family and rotate the user's sessionVersion.
    if (record.tokenHash !== rawHash) {
        await RefreshSession.deleteMany({ userId: record.userId });
        await rotateUserSessionVersion(record.userId);
        throw invalid();
    }

    const { User } = require('../../modules/users/user.model');
    const user = await User.findById(record.userId);

    if (!user || user.role !== 'CUSTOMER' ||
        user.status !== 'ACTIVE' ||
        user.deletedAt || user.blockedAt ||
        !user.isTwoFactorEnabled ||
        String(user.sessionVersion || '0') !== record.sessionVersion) {
        await RefreshSession.deleteOne({ _id: record._id });
        throw invalid();
    }

    const token = await session.issue(user._id, {}, true);

    const decoded = jwt.verify(token, config.jwt.secret, {
        algorithms: ['HS256']
    });

    if (decoded.sv !== record.sessionVersion ||
        decoded.role !== 'CUSTOMER') throw invalid();

    const refreshToken = randomToken();
    const nextHash = digest(refreshToken);

    const rotated = await RefreshSession.findOneAndUpdate({
        _id: record._id,
        tokenHash: rawHash,
        sessionVersion: record.sessionVersion,
        expiresAt: { $gt: now }
    }, {
        $set: {
            tokenHash: nextHash,
            previousTokenHash: rawHash,
            previousValidUntil: null
        }
    }, { new: true });

    if (!rotated) {
        throw invalid();
    }

    return { token, refreshToken };
};

const revoke = async raw => {
    if (validToken(raw)) {
        const rawHash = digest(raw);
        const record = await RefreshSession.findOneAndDelete({
            $or: [
                { tokenHash: rawHash },
                { previousTokenHash: rawHash },
            ]
        });
        if (record?.userId) {
            await RefreshSession.deleteMany({ userId: record.userId });
            await rotateUserSessionVersion(record.userId);
        }
    }
};

/**
 * Full logout revocation (WPT-04):
 * Invalidates both the refresh session(s) AND all active access tokens by
 * rotating the user's sessionVersion, whether the caller supplies a Bearer
 * access token, a refresh token, or both.
 */
const logout = async ({ accessToken, refreshToken } = {}) => {
    let userId = null;

    if (typeof accessToken === 'string' && accessToken.trim()) {
        try {
            const decoded = jwt.verify(accessToken.trim(), config.jwt.secret, {
                algorithms: ['HS256'],
            });
            if (decoded?.id) {
                userId = decoded.id;
            }
        } catch {
            // Expired or invalid access token — continue to check refreshToken
        }
    }

    if (validToken(refreshToken)) {
        const rawHash = digest(refreshToken);
        const record = await RefreshSession.findOneAndDelete({
            $or: [
                { tokenHash: rawHash },
                { previousTokenHash: rawHash },
            ]
        });
        if (!userId && record?.userId) {
            userId = record.userId;
        }
    }

    if (userId) {
        await RefreshSession.deleteMany({ userId });
        await rotateUserSessionVersion(userId);
    }
};

module.exports = { create, refresh, revoke, logout, rotateUserSessionVersion };
