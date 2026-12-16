/**
 * Byte-level GLB JSON patching for post-export fixes.
 *
 * Blender's glTF exporter drops `asset.copyright` and `asset.extras`, but the
 * vinish licence requires the credit line to stay inside every file, and the
 * assembly provenance wants title/author/licence recorded there too. It also
 * emits `KHR_materials_clearcoat` whenever any coat channel differs from its
 * default, even when the coat factor is zero — an inert extension that would
 * still force the runtime into an extension path. Both are fixed here, after
 * export, on the shipped bytes.
 *
 * The container is rebuilt rather than spliced so chunk padding/lengths stay
 * spec-compliant (JSON padded with spaces, BIN with zero bytes, chunk lengths
 * excluding padding).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { parseGlbBuffer, type GltfDocument } from './glb';
import { assert, sha256Buffer } from './util';

export type AssetMetadata = {
    copyright: string;
    extras: Record<string, unknown>;
};

/**
 * Rewrite one GLB with a caller-supplied JSON mutation. Returns the new byte
 * count/hash. The BIN chunk is preserved verbatim; only the JSON chunk changes.
 */
export function rewriteGlbJson(path: string, mutate: (json: GltfDocument) => void): { bytes: number; sha256: string } {
    const original = readFileSync(path);
    const parsed = parseGlbBuffer(original, path);
    const json = parsed.json;
    mutate(json);
    const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
    const jsonPadding = (4 - (jsonBytes.length % 4)) % 4;
    const jsonChunkLength = jsonBytes.length + jsonPadding;
    const bin = parsed.bin;
    const binPadding = bin.length === 0 ? 0 : (4 - (bin.length % 4)) % 4;
    const total = 12 + 8 + jsonChunkLength + (bin.length === 0 ? 0 : 8 + bin.length + binPadding);
    const output = Buffer.alloc(total);
    output.writeUInt32LE(0x46546c67, 0);
    output.writeUInt32LE(2, 4);
    output.writeUInt32LE(total, 8);
    output.writeUInt32LE(jsonChunkLength, 12);
    output.writeUInt32LE(0x4e4f534a, 16);
    jsonBytes.copy(output, 20);
    output.fill(0x20, 20 + jsonBytes.length, 20 + jsonChunkLength);
    if (bin.length > 0) {
        const binStart = 20 + jsonChunkLength;
        output.writeUInt32LE(bin.length, binStart);
        output.writeUInt32LE(0x004e4942, binStart + 4);
        bin.copy(output, binStart + 8);
        output.fill(0, binStart + 8 + bin.length, binStart + 8 + bin.length + binPadding);
    }
    assert(output.length === total, 'GLB rebuild length mismatch');
    writeFileSync(path, output);
    return { bytes: output.length, sha256: sha256Buffer(output) };
}

/**
 * Remove `KHR_materials_clearcoat` only when it is provably inert (factor 0 or
 * absent). Refuses to strip a real coat so appearance cannot change silently.
 */
export function stripInactiveClearcoat(json: GltfDocument): number {
    let removed = 0;
    (json.materials ?? []).forEach((material) => {
        const extension = material.extensions?.KHR_materials_clearcoat as { clearcoatFactor?: number } | undefined;
        if (extension === undefined) return;
        const factor = extension.clearcoatFactor ?? 0;
        assert(factor === 0, `material ${material.name ?? '?'} has an active clearcoat (${factor}); refusing to strip`);
        delete material.extensions?.KHR_materials_clearcoat;
        if (material.extensions !== undefined && Object.keys(material.extensions).length === 0) delete material.extensions;
        removed += 1;
    });
    if (removed > 0 && json.extensionsUsed !== undefined) {
        json.extensionsUsed = json.extensionsUsed.filter((extension) => extension !== 'KHR_materials_clearcoat');
        if (json.extensionsUsed.length === 0) delete json.extensionsUsed;
    }
    if (json.extensionsRequired !== undefined) {
        json.extensionsRequired = json.extensionsRequired.filter((extension) => extension !== 'KHR_materials_clearcoat');
        if (json.extensionsRequired.length === 0) delete json.extensionsRequired;
    }
    return removed;
}

/**
 * Restore the embedded licence credit. `extras` mirrors the source's
 * title/author/licence fields plus the exact source URL/hash and the T37
 * modification list, so attribution survives file copies.
 */
export function applyAssetMetadata(path: string, metadata: AssetMetadata): { bytes: number; sha256: string; stripped: number } {
    let stripped = 0;
    const result = rewriteGlbJson(path, (json) => {
        json.asset.copyright = metadata.copyright;
        json.asset.extras = { ...(json.asset.extras as Record<string, unknown> ?? {}), ...metadata.extras };
        stripped += stripInactiveClearcoat(json);
    });
    return { ...result, stripped };
}
