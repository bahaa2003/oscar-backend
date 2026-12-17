'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const { User } = require('../src/modules/users/user.model');
const PlatformThemeGrant = require('../src/modules/theme/theme.grant.model');

function addThreeMonths(date) {
    const result = new Date(date);
    const day = result.getUTCDate();
    const target = new Date(Date.UTC(
        result.getUTCFullYear(),
        result.getUTCMonth() + 3,
        1,
        result.getUTCHours(),
        result.getUTCMinutes(),
        result.getUTCSeconds(),
        result.getUTCMilliseconds()
    ));
    const lastDay = new Date(Date.UTC(
        target.getUTCFullYear(),
        target.getUTCMonth() + 1,
        0
    )).getUTCDate();
    target.setUTCDate(Math.min(day, lastDay));
    return target;
}

async function main() {
    const ownerId = process.env.THEME_GRANT_OWNER_ID;

    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is missing');
    if (!ownerId || !mongoose.isValidObjectId(ownerId)) {
        throw new Error('THEME_GRANT_OWNER_ID is missing or invalid');
    }

    await mongoose.connect(process.env.MONGO_URI);

    const owner = await User.findById(ownerId).select('role status').lean();
    if (!owner || owner.role !== 'ADMIN' || owner.status !== 'ACTIVE') {
        throw new Error('Configured owner is not an active ADMIN');
    }

    const existing = await PlatformThemeGrant.findOne({
        scopeKey: 'main',
        status: 'ACTIVE'
    }).lean();

    const now = new Date();

    if (existing && new Date(existing.expiresAt) > now) {
        if (
            String(existing.grantedToUserId) === ownerId &&
            String(existing.grantedByUserId) === ownerId &&
            existing.planId === 'THEME_ULTRA'
        ) {
            console.log('THEME_ULTRA grant is already active.');
            console.log('Expires:', new Date(existing.expiresAt).toISOString());
            return;
        }
        throw new Error('Another active platform grant exists; no changes made');
    }

    if (existing) {
        await PlatformThemeGrant.updateOne(
            { _id: existing._id, status: 'ACTIVE' },
            { $set: { status: 'EXPIRED' } }
        );
    }

    const expiresAt = addThreeMonths(now);

    const grant = await PlatformThemeGrant.create({
        scopeKey: 'main',
        planId: 'THEME_ULTRA',
        grantedToUserId: ownerId,
        grantedByUserId: ownerId,
        reason: 'Complimentary owner administrative THEME_ULTRA grant',
        status: 'ACTIVE',
        startsAt: now,
        expiresAt
    });

    console.log('THEME_ULTRA ACTIVATED successfully.');
    console.log('Starts:', grant.startsAt.toISOString());
    console.log('Expires:', grant.expiresAt.toISOString());
}

main()
    .catch((error) => {
        console.error('ACTIVATION FAILED:', error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        if (mongoose.connection.readyState) await mongoose.disconnect();
    });
