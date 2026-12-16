// Minimal PNG decoder for verification only.
//
// The verifier must look at PIXELS, not only at manifest strings: T40's blocking finding was a
// trademark mark that survived inside a texture, which no JSON check can catch. Node in this repo has
// no image decoder (no sharp/pngjs/canvas), so this file implements the narrow subset the pipeline
// emits — 8-bit RGB/RGBA, non-interlaced, all five filter types — using node:zlib for inflate.
//
// Deliberately not a general PNG library: 16-bit, palette, and interlaced inputs throw a clear error
// instead of being mis-decoded, because every texture this pipeline ships is written by
// `blender/texture_utils.py` as 8-bit truecolour.

import { inflateSync } from 'node:zlib';

/** Decoded image: straight 8-bit RGBA, top-down rows. */
export type DecodedImage = { width: number; height: number; data: Uint8Array };

/** Read a big-endian uint32. */
function readUint32(bytes: Uint8Array, offset: number): number {
    return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

/** Paeth predictor from the PNG specification. */
function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

/** Decode an 8-bit PNG (RGB or RGBA, non-interlaced). */
export function decodePng(bytes: Uint8Array): DecodedImage {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (const [index, value] of signature.entries()) {
        if (bytes[index] !== value) throw new Error('decodePng: not a PNG (bad signature)');
    }

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idat: Uint8Array[] = [];

    while (offset < bytes.byteLength) {
        const length = readUint32(bytes, offset);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const payload = bytes.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = readUint32(payload, 0);
            height = readUint32(payload, 4);
            bitDepth = payload[8];
            colorType = payload[9];
            interlace = payload[12];
        } else if (type === 'IDAT') {
            idat.push(payload);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }

    if (bitDepth !== 8) throw new Error(`decodePng: only 8-bit PNGs are supported (got ${bitDepth})`);
    if (interlace !== 0) throw new Error('decodePng: interlaced PNGs are not supported');
    if (colorType !== 2 && colorType !== 6) {
        throw new Error(`decodePng: only RGB(2)/RGBA(6) are supported (got ${colorType})`);
    }
    const channels = colorType === 6 ? 4 : 3;
    const concatenated = new Uint8Array(idat.reduce((total, chunk) => total + chunk.byteLength, 0));
    let cursor = 0;
    for (const chunk of idat) {
        concatenated.set(chunk, cursor);
        cursor += chunk.byteLength;
    }
    const raw = new Uint8Array(inflateSync(concatenated));

    const stride = width * channels;
    const output = new Uint8Array(width * height * 4);
    let previousRow = new Uint8Array(stride);
    for (let row = 0; row < height; row++) {
        const filter = raw[row * (stride + 1)];
        const source = raw.subarray(row * (stride + 1) + 1, row * (stride + 1) + 1 + stride);
        const current = new Uint8Array(stride);
        for (let index = 0; index < stride; index++) {
            const left = index >= channels ? current[index - channels] : 0;
            const up = previousRow[index];
            const upLeft = index >= channels ? previousRow[index - channels] : 0;
            const value = source[index];
            switch (filter) {
                case 0:
                    current[index] = value;
                    break;
                case 1:
                    current[index] = (value + left) & 0xff;
                    break;
                case 2:
                    current[index] = (value + up) & 0xff;
                    break;
                case 3:
                    current[index] = (value + ((left + up) >> 1)) & 0xff;
                    break;
                case 4:
                    current[index] = (value + paeth(left, up, upLeft)) & 0xff;
                    break;
                default:
                    throw new Error(`decodePng: unknown filter ${filter} on row ${row}`);
            }
        }
        for (let column = 0; column < width; column++) {
            const sourceIndex = column * channels;
            const targetIndex = (row * width + column) * 4;
            output[targetIndex] = current[sourceIndex];
            output[targetIndex + 1] = current[sourceIndex + 1];
            output[targetIndex + 2] = current[sourceIndex + 2];
            output[targetIndex + 3] = channels === 4 ? current[sourceIndex + 3] : 255;
        }
        previousRow = current;
    }
    return { width, height, data: output };
}

/** Luminance of one pixel, 0..1. */
export function luminanceAt(image: DecodedImage, x: number, y: number): number {
    const index = (y * image.width + x) * 4;
    return (image.data[index] + image.data[index + 1] + image.data[index + 2]) / (3 * 255);
}

/** Statistics for a rectangular region. */
export type RegionStats = {
    pixels: number;
    minLuminance: number;
    maxLuminance: number;
    meanLuminance: number;
    /** Largest per-column spread across rows — lettering inside a band shows up here. */
    maxColumnSpread: number;
};

/**
 * Measure a rectangular region.
 *
 * `maxColumnSpread` is the diagnostic that catches residual lettering: text inside a band makes one
 * column vary a lot vertically, while clean rubber ribbing is consistent down the column.
 */
export function regionStats(image: DecodedImage, rect: { rowStart: number; rowEnd: number; colStart: number; colEnd: number }): RegionStats {
    const rowEnd = Math.min(rect.rowEnd, image.height);
    const colEnd = Math.min(rect.colEnd, image.width);
    let minLuminance = Infinity;
    let maxLuminance = -Infinity;
    let total = 0;
    let pixels = 0;
    let maxColumnSpread = 0;
    for (let column = rect.colStart; column < colEnd; column++) {
        let columnMin = Infinity;
        let columnMax = -Infinity;
        for (let row = rect.rowStart; row < rowEnd; row++) {
            const value = luminanceAt(image, column, row);
            columnMin = Math.min(columnMin, value);
            columnMax = Math.max(columnMax, value);
            minLuminance = Math.min(minLuminance, value);
            maxLuminance = Math.max(maxLuminance, value);
            total += value;
            pixels += 1;
        }
        maxColumnSpread = Math.max(maxColumnSpread, columnMax - columnMin);
    }
    return {
        pixels,
        minLuminance,
        maxLuminance,
        meanLuminance: pixels > 0 ? total / pixels : 0,
        maxColumnSpread,
    };
}

/** Statistics for a disc region (used for the wheel centre cap). */
export function discStats(image: DecodedImage, centre: { row: number; column: number }, radius: number): RegionStats {
    let minLuminance = Infinity;
    let maxLuminance = -Infinity;
    let total = 0;
    let pixels = 0;
    const rowStart = Math.max(0, Math.floor(centre.row - radius));
    const rowEnd = Math.min(image.height, Math.ceil(centre.row + radius));
    const colStart = Math.max(0, Math.floor(centre.column - radius));
    const colEnd = Math.min(image.width, Math.ceil(centre.column + radius));
    for (let row = rowStart; row < rowEnd; row++) {
        for (let column = colStart; column < colEnd; column++) {
            const distance = Math.hypot(row - centre.row, column - centre.column);
            if (distance > radius) continue;
            const value = luminanceAt(image, column, row);
            minLuminance = Math.min(minLuminance, value);
            maxLuminance = Math.max(maxLuminance, value);
            total += value;
            pixels += 1;
        }
    }
    // For a disc the vertical-spread diagnostic has no meaning (every column crosses the whole disc),
    // so the peak-to-peak range is reported instead: a blanked cap is uniform, a badge is not.
    return {
        pixels,
        minLuminance,
        maxLuminance,
        meanLuminance: pixels > 0 ? total / pixels : 0,
        maxColumnSpread: maxLuminance - minLuminance,
    };
}

/**
 * Deviation of one pixel from the neutral tangent-space normal (0.5, 0.5, 1.0).
 *
 * T51: the brand-obscuring gates run on this — the T47 blocker was that the embossed marks survived in
 * the NORMAL maps while the base-colour-only gate passed. A flattened band has ~0 deviation spread
 * across its columns; embossing does not.
 */
export function normalDeviationAt(image: DecodedImage, x: number, y: number): number {
    const index = (y * image.width + x) * 4;
    return Math.hypot(image.data[index] / 255 - 0.5, image.data[index + 1] / 255 - 0.5);
}

/** Stats for a rectangular region of a normal map, measuring deviation from neutral. */
export function normalRegionStats(image: DecodedImage, rect: { rowStart: number; rowEnd: number; colStart: number; colEnd: number }): RegionStats {
    const rowEnd = Math.min(rect.rowEnd, image.height);
    const colEnd = Math.min(rect.colEnd, image.width);
    let minDeviation = Infinity;
    let maxDeviation = -Infinity;
    let total = 0;
    let pixels = 0;
    let maxColumnSpread = 0;
    for (let column = rect.colStart; column < colEnd; column++) {
        let columnMin = Infinity;
        let columnMax = -Infinity;
        for (let row = rect.rowStart; row < rowEnd; row++) {
            const value = normalDeviationAt(image, column, row);
            columnMin = Math.min(columnMin, value);
            columnMax = Math.max(columnMax, value);
            minDeviation = Math.min(minDeviation, value);
            maxDeviation = Math.max(maxDeviation, value);
            total += value;
            pixels += 1;
        }
        maxColumnSpread = Math.max(maxColumnSpread, columnMax - columnMin);
    }
    return {
        pixels,
        minLuminance: minDeviation,
        maxLuminance: maxDeviation,
        meanLuminance: pixels > 0 ? total / pixels : 0,
        maxColumnSpread,
    };
}

/** Stats for a disc region of a normal map, measuring deviation from neutral. */
export function normalDiscStats(image: DecodedImage, centre: { row: number; column: number }, radius: number): RegionStats {
    let minDeviation = Infinity;
    let maxDeviation = -Infinity;
    let total = 0;
    let pixels = 0;
    for (let row = Math.max(0, Math.floor(centre.row - radius)); row < Math.min(image.height, Math.ceil(centre.row + radius)); row++) {
        for (let column = Math.max(0, Math.floor(centre.column - radius)); column < Math.min(image.width, Math.ceil(centre.column + radius)); column++) {
            if (Math.hypot(row - centre.row, column - centre.column) > radius) continue;
            const value = normalDeviationAt(image, column, row);
            minDeviation = Math.min(minDeviation, value);
            maxDeviation = Math.max(maxDeviation, value);
            total += value;
            pixels += 1;
        }
    }
    return {
        pixels,
        minLuminance: minDeviation,
        maxLuminance: maxDeviation,
        meanLuminance: pixels > 0 ? total / pixels : 0,
        maxColumnSpread: maxDeviation - minDeviation,
    };
}

/**
 * Compare a shipped region against the same region of a source image.
 *
 * The point is the T51 gate "no shipped texture may still be the source": a texture that was never
 * patched is byte-for-byte a box-downscaled (and, if the importer flipped rows, flipped) copy of the
 * source in the guarded region. Sampling is nearest-neighbour at the source scale, which is exact for
 * the ratio 4×/8× and more than enough to decide "changed or not".
 */
export function regionDifference(
    shipped: DecodedImage,
    shippedRect: { rowStart: number; rowEnd: number; colStart: number; colEnd: number },
    source: DecodedImage,
    sourceRect: { rowStart: number; rowEnd: number; colStart: number; colEnd: number },
    metric: 'luminance' | 'normal',
    flipped: boolean,
): { pixels: number; changedFraction: number; maxDelta: number } {
    const read = metric === 'luminance' ? luminanceAt : normalDeviationAt;
    const rowEnd = Math.min(shippedRect.rowEnd, shipped.height);
    const colEnd = Math.min(shippedRect.colEnd, shipped.width);
    let changed = 0;
    let pixels = 0;
    let maxDelta = 0;
    for (let row = Math.max(0, shippedRect.rowStart); row < rowEnd; row++) {
        const sourceRow = flipped
            ? Math.min(sourceRect.rowEnd - 1, sourceRect.rowStart + Math.round(((rowEnd - 1 - row) * (sourceRect.rowEnd - sourceRect.rowStart)) / Math.max(rowEnd - shippedRect.rowStart, 1)))
            : Math.min(sourceRect.rowEnd - 1, sourceRect.rowStart + Math.round(((row - shippedRect.rowStart) * (sourceRect.rowEnd - sourceRect.rowStart)) / Math.max(rowEnd - shippedRect.rowStart, 1)));
        for (let column = Math.max(0, shippedRect.colStart); column < colEnd; column++) {
            // The guarded bands are full-width, so a column maps proportionally; clamp to the source rect.
            const sourceColumn = Math.min(
                sourceRect.colEnd - 1,
                sourceRect.colStart + Math.round(((column - shippedRect.colStart) * (sourceRect.colEnd - sourceRect.colStart)) / Math.max(colEnd - shippedRect.colStart, 1)),
            );
            const delta = Math.abs(read(shipped, column, row) - read(source, sourceColumn, sourceRow));
            if (delta > 2 / 255) changed += 1;
            maxDelta = Math.max(maxDelta, delta);
            pixels += 1;
        }
    }
    return { pixels, changedFraction: pixels > 0 ? changed / pixels : 0, maxDelta };
}
