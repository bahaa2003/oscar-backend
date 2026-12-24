'use strict';

/**
 * uploadCacheHeaders.test.js — Cache-Control on public upload folders:
 * catalogue images are cached for 30 days, profile photos stay in the
 * browser only, and the existing sandbox headers are kept.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const sharp = require('sharp');

const app = require('../app');

const UPLOADS_ROOT = path.join(__dirname, '..', '..', 'uploads');
const created = [];
let server;
let baseUrl;

const get = (urlPath) => new Promise((resolve, reject) => {
    const req = http.request(new URL(urlPath, baseUrl), { method: 'GET', headers: {} }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
});

const place = async (folder) => {
    const dir = path.join(UPLOADS_ROOT, folder);
    const existed = fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true });
    const name = `cache-test-${crypto.randomBytes(6).toString('hex')}.png`;
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer());
    created.push({ filePath, dir, existed });
    return name;
};

beforeAll(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const { filePath, dir, existed } of created) {
        fs.rmSync(filePath, { force: true });
        if (!existed) fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('product images are cached long and publicly', async () => {
    const name = await place('products');
    const res = await get(`/uploads/products/${name}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=2592000');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
});

test('profile photos are cached by the browser only', async () => {
    const name = await place('avatars');
    const res = await get(`/uploads/avatars/${name}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=86400');
});
