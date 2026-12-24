'use strict';

/**
 * Animated PNG (APNG) uploads keep every frame: libvips reads an APNG as a
 * single still image, so the optimiser must detect it itself.
 */

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { isAnimatedPngBuffer, isAnimatedPngFile } = require('../shared/utils/animatedPng');
const optimize = require('../shared/services/optimizeStorefrontImage');

const zlib = require('zlib');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    return c >>> 0;
});
const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
};
const u32 = (...values) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));
const u16 = (...values) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; }));
// Stored (uncompressed) frames: large, so any re-encode would look "worth it".
const frameData = (w, h, seed) => {
    const rows = [];
    for (let y = 0; y < h; y += 1) {
        const row = Buffer.alloc(1 + w * 4);
        for (let x = 0; x < w; x += 1) row.writeUInt32BE((((x * 7) + (y * 13) + (seed * 101)) & 0xff) * 0x01010100 + 0xff, 1 + (x * 4));
        rows.push(row);
    }
    return zlib.deflateSync(Buffer.concat(rows), { level: 0 });
};
const fcTL = (seq, w, h) => chunk('fcTL', Buffer.concat([u32(seq, w, h, 0, 0), u16(1, 10), Buffer.from([0, 0])]));
const buildApng = (w, h) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.concat([u32(w, h), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('acTL', u32(2, 0)),
    fcTL(0, w, h),
    chunk('IDAT', frameData(w, h, 1)),
    fcTL(1, w, h),
    chunk('fdAT', Buffer.concat([u32(2), frameData(w, h, 2)])),
    chunk('IEND', Buffer.alloc(0)),
]);

let dir;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oscar-apng-')); });
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

test('detects APNG from bytes and from a file; still PNGs are not flagged', async () => {
    const apng = buildApng(64, 64);
    const still = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#123456' } }).png().toBuffer();
    expect(isAnimatedPngBuffer(apng)).toBe(true);
    expect(isAnimatedPngBuffer(still)).toBe(false);
    await fs.writeFile(path.join(dir, 'a.png'), apng);
    await fs.writeFile(path.join(dir, 's.png'), still);
    await expect(isAnimatedPngFile(path.join(dir, 'a.png'))).resolves.toBe(true);
    await expect(isAnimatedPngFile(path.join(dir, 's.png'))).resolves.toBe(false);
});

test('an oversized APNG product image is stored as uploaded, not as a still WebP', async () => {
    const apng = buildApng(2000, 200);
    const original = path.join(dir, 'upload.png');
    await fs.writeFile(original, apng);
    const file = { path: original, filename: 'upload.png', mimetype: 'image/png' };
    const result = await optimize(file);
    expect(result).toBe(file);
    expect((await fs.readFile(original)).equals(apng)).toBe(true);
    expect(await fs.readdir(dir)).toEqual(['upload.png']);
});
