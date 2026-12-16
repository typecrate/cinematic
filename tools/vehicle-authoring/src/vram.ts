// Texture-VRAM accounting for the eight shipped vehicle GLBs.
//
// Why this exists (T65): the T51/T55d record reported only the gross sum of each GLB's
// `vramBytes` (80.33 MiB). That is the worst case when every GLB uploads its own embedded images,
// but several images are byte-identical across files: the car wheel and the four tank running-gear
// GLBs embed the same CC0 steel set, and the tank hull and turret embed the same paint set. The
// public record must state both the gross worst case and the unique-content figure, and it must
// derive them from the bytes rather than from asset names. Deduplicating by image name would miss
// `car-steel-*` vs `tank-steel-*`, which are identical content under different names.
//
// The helper hashes each embedded image's bufferView bytes, groups by SHA-256 and charges the
// inspection's per-image `vramBytes` (width × height × 4 plus the decoder's mip allowance) once per
// extra copy. External (URI) images are rejected: every vehicle image is embedded, and silently
// skipping one would understate the figure.

import { basename } from 'node:path';
import { readBytes, sha256Bytes } from './io';
import type { Inspection } from './inspect';
import { parseGlb } from './gltf';

/** One embedded image with the content hash used for deduplication. */
export type VramImage = {
    file: string;
    /** glTF image name; null when the exporter omitted it. */
    name: string | null;
    width: number;
    height: number;
    bytes: number;
    vramBytes: number;
    sha256: string;
};

/** One set of byte-identical images and the VRAM charged for each extra copy. */
export type VramDuplicateGroup = {
    sha256: string;
    copies: number;
    vramBytes: number;
    images: { file: string; name: string | null }[];
};

/** Gross / duplicated / unique texture VRAM for a set of inspected GLBs. */
export type VramSummary = {
    grossBytes: number;
    duplicatedBytes: number;
    uniqueBytes: number;
    images: VramImage[];
    duplicateGroups: VramDuplicateGroup[];
};

/** Read one GLB's embedded images and hash their exact bufferView bytes. */
async function embeddedImages(file: string, inspection: Inspection, bytes: Uint8Array): Promise<VramImage[]> {
    const document = parseGlb(bytes);
    const images = document.json.images ?? [];
    if (images.length !== inspection.images.length) {
        throw new Error(
            `vram: ${file} inspection lists ${inspection.images.length} image(s) but the GLB declares ${images.length}`,
        );
    }
    if (inspection.images.length > 0 && !document.bin) {
        throw new Error(`vram: ${file} has images but no GLB binary chunk`);
    }
    return inspection.images.map((image, index) => {
        const declaration = images[index];
        if (declaration.bufferView === undefined) {
            // The vehicle pipeline embeds every map; an external URI would need a second file read and
            // could live outside the bundle, so fail instead of silently omitting it from the total.
            throw new Error(`vram: ${file} image ${index} (${image.name}) is not an embedded bufferView`);
        }
        const view = document.json.bufferViews?.[declaration.bufferView];
        if (!view) throw new Error(`vram: ${file} image ${index} references missing bufferView`);
        const start = view.byteOffset ?? 0;
        const end = start + view.byteLength;
        return {
            // Store the basename, not the workspace-absolute path: the summary/provenance documents
            // must not leak the authoring machine's Temp layout.
            file: basename(file),
            name: image.name,
            width: image.width,
            height: image.height,
            bytes: image.bytes,
            vramBytes: image.vramBytes,
            sha256: sha256Bytes(document.bin!.subarray(start, end)),
        };
    });
}

/**
 * Compute gross, duplicated and unique texture VRAM for the supplied GLBs.
 *
 * `files` order is preserved so the per-image report is deterministic. The caller is responsible
 * for matching each inspection to the file it was produced from (see `report/validation.json`).
 */
export async function summarizeVram(files: { path: string; inspection: Inspection }[]): Promise<VramSummary> {
    const images: VramImage[] = [];
    for (const { path, inspection } of files) {
        images.push(...(await embeddedImages(path, inspection, await readBytes(path))));
    }

    const groups = new Map<string, VramImage[]>();
    for (const image of images) {
        const existing = groups.get(image.sha256);
        if (existing) existing.push(image);
        else groups.set(image.sha256, [image]);
    }

    const duplicateGroups: VramDuplicateGroup[] = [];
    let duplicatedBytes = 0;
    for (const [sha256, copies] of groups) {
        if (copies.length < 2) continue;
        // Any copy inside a group has the same dimensions, hence the same `vramBytes`; assert that
        // rather than trusting it, because a same-bytes/different-size pair would be impossible PNGs.
        const vramBytes = copies[0].vramBytes;
        if (copies.some((image) => image.vramBytes !== vramBytes)) {
            throw new Error(`vram: identical image bytes ${sha256.slice(0, 12)} reported with different VRAM`);
        }
        duplicatedBytes += vramBytes * (copies.length - 1);
        duplicateGroups.push({
            sha256,
            copies: copies.length,
            vramBytes,
            images: copies.map((image) => ({ file: image.file, name: image.name })),
        });
    }

    const grossBytes = images.reduce((sum, image) => sum + image.vramBytes, 0);
    duplicateGroups.sort((left, right) => left.sha256.localeCompare(right.sha256));
    return { grossBytes, duplicatedBytes, uniqueBytes: grossBytes - duplicatedBytes, images, duplicateGroups };
}
