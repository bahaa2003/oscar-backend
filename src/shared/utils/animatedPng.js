'use strict';

/**
 * animatedPng.js — detect animated PNG (APNG) files.
 *
 * libvips (and so sharp) reads an APNG as one still frame: metadata reports
 * no extra pages, so a `pages > 1` check does not catch it and any re-encode
 * keeps only the first frame. An APNG is recognised from its chunk layout:
 * an acTL chunk appears before the first IDAT.
 */

const fsp = require('fs/promises');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_CHUNKS = 64;

/** Walk chunk headers with `readHeader(offset)` until acTL, IDAT or IEND. */
const scanChunks = async (readHeader) => {
    let offset = 8;
    for (let i = 0; i < MAX_CHUNKS; i += 1) {
        const header = await readHeader(offset);
        if (!header || header.length < 8) return false;
        const type = header.toString('ascii', 4, 8);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        offset += 12 + header.readUInt32BE(0);
    }
    return false;
};

/** @param {Buffer} buffer the whole file (or at least its first chunks) */
const isAnimatedPngBuffer = (buffer) => {
    if (!Buffer.isBuffer(buffer) || buffer.length < 16 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
    let offset = 8;
    for (let i = 0; i < MAX_CHUNKS && offset + 8 <= buffer.length; i += 1) {
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        offset += 12 + buffer.readUInt32BE(offset);
    }
    return false;
};

/** @param {string} filePath reads only the chunk headers, never the whole file */
const isAnimatedPngFile = async (filePath) => {
    const handle = await fsp.open(filePath, 'r');
    try {
        const signature = Buffer.alloc(8);
        const { bytesRead } = await handle.read(signature, 0, 8, 0);
        if (bytesRead < 8 || !signature.equals(PNG_SIGNATURE)) return false;
        return await scanChunks(async (offset) => {
            const header = Buffer.alloc(8);
            const result = await handle.read(header, 0, 8, offset);
            return result.bytesRead < 8 ? null : header;
        });
    } finally {
        await handle.close();
    }
};

module.exports = { isAnimatedPngBuffer, isAnimatedPngFile };
