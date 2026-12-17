/**
 * Independent KTX2 header parser and IBL contract validator.
 *
 * Why this exists: `ktx validate` is the authoritative KTX-Software check, but
 * the renderer asset contract also needs a tool-independent audit of the exact
 * bytes the runtime serves. This module reads the KTX2 header with Node
 * `Buffer` primitives only (no libktx linkage) and asserts:
 *   - KTX2 identifier ("\xABKTX 20\xBB\r\n\x1A\n")
 *   - vkFormat 123 (VK_FORMAT_E5B9G9R9_UFLOAT_PACK32)
 *   - typeSize 4, faceCount 6, supercompressionScheme 2 (KTX_SS_ZSTD)
 *   - DFD byte length 124 (and DFD total-size word 124)
 *   - diffuse 32x32 / 1 level, specular 256x256 / 8 levels (via expectation)
 *   - every level's uncompressedByteLength === side^2 * 6 faces * 4 bytes
 *
 * It is imported by tools/ibl-authoring/build.ts. There is no CLI entrypoint in
 * this file because vite-node does not place the script path in process.argv,
 * so a main-module guard would be unreliable; invoke the validator through
 * `yarn vite-node tools/ibl-authoring/build.ts --validate-only`.
 */

import { createHash } from 'node:crypto';

// KTX2 file identifier (KTX2 spec section 3.1).
const KTX2_IDENTIFIER: readonly number[] = [
    0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a
];

// Header=80 bytes; the level index that follows has one 24-byte entry per level.
const KTX2_HEADER_SIZE = 80;
const KTX2_LEVEL_ENTRY_SIZE = 24;

// Fixed contract for both runtime IBL files (checked by ktx info/validate too).
export const RGB9E5_ZSTD_CONTRACT = {
    vkFormat: 123,
    typeSize: 4,
    faceCount: 6,
    layerCount: 0,
    pixelDepth: 0,
    supercompressionScheme: 2,
    dfdByteLength: 124,
    dfdTotalSize: 124,
    supercompressionGlobalDataByteLength: 0
} as const;

/** One KTX2 level-index entry: offsets into the file and uncompressed geometry. */
export interface Ktx2LevelEntry {
    level: number;
    byteOffset: number;
    byteLength: number;
    uncompressedByteLength: number;
}

/** Parsed KTX2 header plus level index (offsets are absolute file offsets). */
export interface Ktx2Header {
    vkFormat: number;
    typeSize: number;
    pixelWidth: number;
    pixelHeight: number;
    pixelDepth: number;
    layerCount: number;
    faceCount: number;
    levelCount: number;
    supercompressionScheme: number;
    dfdByteOffset: number;
    dfdByteLength: number;
    dfdTotalSize: number;
    kvdByteOffset: number;
    kvdByteLength: number;
    sgdByteOffset: number;
    sgdByteLength: number;
    levels: Ktx2LevelEntry[];
}

/** Expected base geometry for one cubemap asset (level count + square base). */
export interface IblGeometryExpectation {
    width: number;
    height: number;
    levelCount: number;
}

/** Independent header validation result; `header` is null only on parse failure. */
export interface IblValidationResult {
    header: Ktx2Header | null;
    errors: string[];
}

/** SHA-256 digest of a buffer as lowercase hex (used for provenance checks). */
export function sha256Hex(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

// KTX2 uint64 fields may exceed JS safe integers in theory. These files are
// small, so reject any out-of-range value rather than silently truncating.
function readUint64(buffer: Buffer, offset: number, label: string): number {
    const value = buffer.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`KTX2 ${label} exceeds Number.MAX_SAFE_INTEGER at byte ${offset}`);
    }
    return Number(value);
}

/**
 * Parse the KTX2 identifier, fixed 80-byte header, DFD total-size word and level
 * index. Throws only for structural failures (bad magic, truncated file, bad
 * level count); semantic contract violations are collected by validateIblKtx2.
 */
export function parseKtx2Header(buffer: Buffer): Ktx2Header {
    if (buffer.length < KTX2_HEADER_SIZE) {
        throw new Error(`KTX2 file too short for a header: ${buffer.length} bytes`);
    }
    for (const [index, expected] of KTX2_IDENTIFIER.entries()) {
        const actual = buffer[index];
        if (actual !== expected) {
            throw new Error(
                `Not a KTX2 file: identifier byte ${index} is 0x${actual.toString(16).padStart(2, '0')}, ` +
                    `expected 0x${expected.toString(16).padStart(2, '0')}`
            );
        }
    }

    // Fixed header fields start immediately after the 12-byte identifier.
    const vkFormat = buffer.readUInt32LE(12);
    const typeSize = buffer.readUInt32LE(16);
    const pixelWidth = buffer.readUInt32LE(20);
    const pixelHeight = buffer.readUInt32LE(24);
    const pixelDepth = buffer.readUInt32LE(28);
    const layerCount = buffer.readUInt32LE(32);
    const faceCount = buffer.readUInt32LE(36);
    const levelCount = buffer.readUInt32LE(40);
    const supercompressionScheme = buffer.readUInt32LE(44);
    const dfdByteOffset = buffer.readUInt32LE(48);
    const dfdByteLength = buffer.readUInt32LE(52);
    const kvdByteOffset = buffer.readUInt32LE(56);
    const kvdByteLength = buffer.readUInt32LE(60);
    const sgdByteOffset = readUint64(buffer, 64, 'supercompressionGlobalData.byteOffset');
    const sgdByteLength = readUint64(buffer, 72, 'supercompressionGlobalData.byteLength');

    if (levelCount < 1) {
        throw new Error(`KTX2 levelCount must be at least 1, got ${levelCount}`);
    }
    const levelIndexEnd = KTX2_HEADER_SIZE + levelCount * KTX2_LEVEL_ENTRY_SIZE;
    if (buffer.length < levelIndexEnd) {
        throw new Error(
            `KTX2 file too short for ${levelCount} level-index entries: ` +
                `${buffer.length} bytes < ${levelIndexEnd}`
        );
    }

    // Read level entries; offsets are absolute file offsets (largest level is
    // often stored last because ktx create writes small mips first).
    const levels: Ktx2LevelEntry[] = [];
    for (let level = 0; level < levelCount; level += 1) {
        const entryOffset = KTX2_HEADER_SIZE + level * KTX2_LEVEL_ENTRY_SIZE;
        levels.push({
            level,
            byteOffset: readUint64(buffer, entryOffset, `level[${level}].byteOffset`),
            byteLength: readUint64(buffer, entryOffset + 8, `level[${level}].byteLength`),
            uncompressedByteLength: readUint64(
                buffer,
                entryOffset + 16,
                `level[${level}].uncompressedByteLength`
            )
        });
    }

    // DFD starts with a uint32 total-size word that equals dfdByteLength for a
    // well-formed KTX2 file with no padding after the descriptor.
    if (dfdByteLength < 4 || dfdByteOffset + dfdByteLength > buffer.length) {
        throw new Error(
            `KTX2 DFD range is invalid: offset ${dfdByteOffset}, length ${dfdByteLength}, ` +
                `file bytes ${buffer.length}`
        );
    }
    const dfdTotalSize = buffer.readUInt32LE(dfdByteOffset);

    return {
        vkFormat,
        typeSize,
        pixelWidth,
        pixelHeight,
        pixelDepth,
        layerCount,
        faceCount,
        levelCount,
        supercompressionScheme,
        dfdByteOffset,
        dfdByteLength,
        dfdTotalSize,
        kvdByteOffset,
        kvdByteLength,
        sgdByteOffset,
        sgdByteLength,
        levels
    };
}

/** Build the small deterministic header summary recorded in provenance.json. */
export function describeHeader(header: Ktx2Header): {
    vkFormat: number;
    typeSize: number;
    faceCount: number;
    pixelWidth: number;
    pixelHeight: number;
    levelCount: number;
    supercompressionScheme: number;
    dfdByteLength: number;
    levels: Array<{ level: number; side: number; byteLength: number; uncompressedByteLength: number }>;
} {
    return {
        vkFormat: header.vkFormat,
        typeSize: header.typeSize,
        faceCount: header.faceCount,
        pixelWidth: header.pixelWidth,
        pixelHeight: header.pixelHeight,
        levelCount: header.levelCount,
        supercompressionScheme: header.supercompressionScheme,
        dfdByteLength: header.dfdByteLength,
        levels: header.levels.map((entry) => ({
            level: entry.level,
            side: Math.max(1, header.pixelWidth >> entry.level),
            byteLength: entry.byteLength,
            uncompressedByteLength: entry.uncompressedByteLength
        }))
    };
}

/**
 * Validate a parsed or raw KTX2 buffer against both the fixed RGB9E5+Zstd
 * contract and the expected base geometry. Returns exact mismatch messages;
 * callers treat a non-empty `errors` list as a hard failure.
 */
export function validateIblKtx2(buffer: Buffer, expectation: IblGeometryExpectation): IblValidationResult {
    let header: Ktx2Header;
    try {
        header = parseKtx2Header(buffer);
    } catch (cause) {
        return { header: null, errors: [cause instanceof Error ? cause.message : String(cause)] };
    }

    const errors: string[] = [];
    const expectEqual = (label: string, actual: number, expected: number): void => {
        if (actual !== expected) errors.push(`${label}: expected ${expected}, got ${actual}`);
    };

    // Fixed format/encoding contract for both diffuse and specular runtime maps.
    expectEqual('vkFormat', header.vkFormat, RGB9E5_ZSTD_CONTRACT.vkFormat);
    expectEqual('typeSize', header.typeSize, RGB9E5_ZSTD_CONTRACT.typeSize);
    expectEqual('faceCount', header.faceCount, RGB9E5_ZSTD_CONTRACT.faceCount);
    expectEqual('layerCount', header.layerCount, RGB9E5_ZSTD_CONTRACT.layerCount);
    expectEqual('pixelDepth', header.pixelDepth, RGB9E5_ZSTD_CONTRACT.pixelDepth);
    expectEqual(
        'supercompressionScheme',
        header.supercompressionScheme,
        RGB9E5_ZSTD_CONTRACT.supercompressionScheme
    );
    expectEqual('dfdByteLength', header.dfdByteLength, RGB9E5_ZSTD_CONTRACT.dfdByteLength);
    expectEqual('dfdTotalSize', header.dfdTotalSize, RGB9E5_ZSTD_CONTRACT.dfdTotalSize);
    expectEqual(
        'supercompressionGlobalData.byteLength',
        header.sgdByteLength,
        RGB9E5_ZSTD_CONTRACT.supercompressionGlobalDataByteLength
    );
    expectEqual('pixelWidth', header.pixelWidth, expectation.width);
    expectEqual('pixelHeight', header.pixelHeight, expectation.height);
    expectEqual('levelCount', header.levelCount, expectation.levelCount);

    // Per-level geometry: every face is 4 bytes (RGB9E5), six faces per level.
    const levelCount = Math.min(header.levelCount, expectation.levelCount);
    for (let level = 0; level < levelCount; level += 1) {
        const entry = header.levels[level];
        if (entry === undefined) {
            errors.push(`level[${level}]: missing level-index entry`);
            continue;
        }
        const side = Math.max(1, expectation.width >> level);
        const expectedUncompressed = side * side * 6 * 4;
        expectEqual(
            `level[${level}].uncompressedByteLength`,
            entry.uncompressedByteLength,
            expectedUncompressed
        );
        if (entry.byteLength < 1) {
            errors.push(`level[${level}].byteLength: expected > 0, got ${entry.byteLength}`);
        }
        if (entry.byteOffset + entry.byteLength > buffer.length) {
            errors.push(
                `level[${level}] data exceeds file: offset ${entry.byteOffset} + ` +
                    `length ${entry.byteLength} > file bytes ${buffer.length}`
            );
        }
        // Level payload must not overlap the header + level index.
        if (entry.byteOffset < KTX2_HEADER_SIZE + header.levelCount * KTX2_LEVEL_ENTRY_SIZE) {
            errors.push(
                `level[${level}].byteOffset ${entry.byteOffset} overlaps the KTX2 header/index ` +
                    `(${KTX2_HEADER_SIZE + header.levelCount * KTX2_LEVEL_ENTRY_SIZE} bytes)`
            );
        }
    }
    // If the header claims more levels than expected, report the extra ones too.
    if (header.levelCount !== expectation.levelCount) {
        errors.push(
            `level index has ${header.levelCount} entries; expected ${expectation.levelCount}`
        );
    }

    return { header, errors };
}
