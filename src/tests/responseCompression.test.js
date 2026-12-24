'use strict';

/**
 * responseCompression.test.js — JSON responses are gzip-compressed when the
 * client asks for it, and the payload is unchanged.
 */

const http = require('http');
const zlib = require('zlib');
const { connectTestDB, disconnectTestDB } = require('./testHelpers');
const { Category } = require('../modules/categories/category.model');

const app = require('../app');

let server;
let baseUrl;

/** GET through a real socket; the body is gunzipped by hand when needed. */
const get = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(new URL(urlPath, baseUrl), { method: 'GET', headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
            let raw = Buffer.concat(chunks);
            if (res.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
            let body = null;
            try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
            resolve({ status: res.statusCode, headers: res.headers, body });
        });
    });
    req.on('error', reject);
    req.end();
});

beforeAll(async () => {
    await connectTestDB();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    await Category.insertMany(Array.from({ length: 40 }, (_, i) => ({
        name: `Compression test category ${i}`,
        nameAr: `تصنيف اختبار ${i}`,
        isActive: true,
    })));
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await Category.deleteMany({ name: /^Compression test category / });
    await disconnectTestDB();
});

describe('response compression', () => {
    it('gzips large JSON responses and leaves the payload unchanged', async () => {
        const res = await get('/api/categories', { 'Accept-Encoding': 'gzip' });
        expect(res.status).toBe(200);
        expect(res.headers['content-encoding']).toBe('gzip');
        expect(res.headers.vary).toMatch(/Accept-Encoding/i);
        expect(res.body.success).toBe(true);
        const names = JSON.stringify(res.body);
        for (let i = 0; i < 40; i += 1) expect(names).toContain(`Compression test category ${i}`);
    });

    it('does not compress when the client does not ask for it', async () => {
        const res = await get('/api/categories', { 'Accept-Encoding': 'identity' });
        expect(res.status).toBe(200);
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.body.success).toBe(true);
    });
});
