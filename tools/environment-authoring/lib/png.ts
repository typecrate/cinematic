/**
 * Minimal PNG codec (8-bit RGB/RGBA decode, 16-bit grayscale encode).
 *
 * The DEM source used by T38 is the terrain-tiles "Terrarium" encoding, which
 * packs elevation into an 8-bit RGB PNG per map tile. Node's `zlib` gives us the
 * DEFLATE layer, so a tiny purpose-built codec keeps the pipeline dependency-free
 * (no sharp/canvas install, no global modules) while decoding exactly the tile
 * shape the source publishes. The encoder writes the 16-bit heightmap as a
 * human-inspectable PNG alongside the raw `.r16` Blender consumes.
 *
 * Supported decode subset: colour types 2 (RGB) and 6 (RGBA), bit depth 8,
 * no interlace. Anything else throws instead of guessing — the source is pinned
 * to that shape and a silent misdecode would corrupt the terrain.
 */

import { deflateSync, inflateSync } from 'node:zlib';

export type Raster8 = { width: number; height: number; channels: 3 | 4; data: Buffer };

export function decodePng(bytes: Buffer): Raster8 {
    const signature = bytes.subarray(0, 8).toString('hex');
    if (signature !== '89504e470d0a1a0a') throw new Error('not a PNG');

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idat: Buffer[] = [];
    while (offset < bytes.length) {
        const length = bytes.readUInt32BE(offset);
        const type = bytes.toString('ascii', offset + 4, offset + 8);
        const data = bytes.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data.readUInt8(8);
            colorType = data.readUInt8(9);
            interlace = data.readUInt8(12);
        } else if (type === 'IDAT') {
            idat.push(data);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }
    if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
    if (colorType !== 2 && colorType !== 6) throw new Error(`unsupported PNG colour type ${colorType}`);
    if (interlace !== 0) throw new Error('interlaced PNG is not supported');

    const channels = colorType === 6 ? (4 as const) : (3 as const);
    const stride = width * channels;
    const raw = inflateSync(Buffer.concat(idat));
    const out = Buffer.alloc(width * height * channels);
    let previous = Buffer.alloc(stride);
    for (let row = 0; row < height; row += 1) {
        const filter = raw[row * (stride + 1)];
        const scanline = raw.subarray(row * (stride + 1) + 1, row * (stride + 1) + 1 + stride);
        const current = Buffer.alloc(stride);
        unfilter(filter, scanline, previous, current, channels);
        current.copy(out, row * stride);
        previous = current;
    }
    return { width, height, channels, data: out };
}

function paeth(left: number, up: number, upLeft: number): number {
    const estimate = left + up - upLeft;
    const distanceLeft = Math.abs(estimate - left);
    const distanceUp = Math.abs(estimate - up);
    const distanceUpLeft = Math.abs(estimate - upLeft);
    if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
    return distanceUp <= distanceUpLeft ? up : upLeft;
}

function unfilter(filter: number, scanline: Buffer, previous: Buffer, out: Buffer, channels: number): void {
    const stride = out.length;
    for (let index = 0; index < stride; index += 1) {
        const raw = scanline[index];
        const left = index >= channels ? out[index - channels] : 0;
        const up = previous[index];
        const upLeft = index >= channels ? previous[index - channels] : 0;
        let value: number;
        switch (filter) {
            case 0:
                value = raw;
                break;
            case 1:
                value = raw + left;
                break;
            case 2:
                value = raw + up;
                break;
            case 3:
                value = raw + ((left + up) >> 1);
                break;
            case 4:
                value = raw + paeth(left, up, upLeft);
                break;
            default:
                throw new Error(`unknown PNG filter ${filter}`);
        }
        out[index] = value & 0xff;
    }
}

function crc32(buffer: Buffer): number {
    // Standard PNG CRC-32 (polynomial 0xEDB88320), table built once per call site.
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        table[index] = value >>> 0;
    }
    let crc = 0xffffffff;
    for (const byte of buffer) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 0);
    return Buffer.concat([header, data, crc]);
}

/**
 * Encode a 16-bit grayscale PNG from normalized heights (0..1). Used for the
 * `heightmap.png` evidence file; Blender reads the exact `heightmap.r16` instead
 * so no 16-bit PNG decode exists on the Blender side.
 */
export function encodeGray16Png(width: number, height: number, values: Float32Array): Buffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.writeUInt8(16, 8);
    header.writeUInt8(0, 9);
    header.writeUInt8(0, 10);
    header.writeUInt8(0, 11);
    header.writeUInt8(0, 12);
    const rows: Buffer[] = [];
    for (let row = 0; row < height; row += 1) {
        const line = Buffer.alloc(1 + width * 2);
        line[0] = 0;
        for (let column = 0; column < width; column += 1) {
            const value = Math.max(0, Math.min(1, values[row * width + column]));
            line.writeUInt16BE(Math.round(value * 65535), 1 + column * 2);
        }
        rows.push(line);
    }
    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}
