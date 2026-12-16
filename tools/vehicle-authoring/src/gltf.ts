// glTF 2.0 / GLB container parsing and serialisation.
//
// Scope: exactly the structural layer this pipeline needs — the JSON document model,
// GLB chunk packing/unpacking, and buffer alignment rules. Accessor decoding lives in
// `accessor.ts`, semantic validation in `inspect.ts`.
//
// References used:
// - glTF 2.0 container spec (GLB header: magic 0x46546C67, version 2, JSON chunk type
//   0x4E4F534A, BIN chunk type 0x004E4942, every chunk 4-byte aligned).
// - https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html
//
// Edge cases handled explicitly:
// - JSON chunk padded with 0x20 (space) because JSON parsers reject NUL bytes; BIN
//   chunk padded with 0x00. Some exporters pad JSON with NULs, so parsing tolerates
//   trailing NUL/space before `JSON.parse`.
// - Trailing garbage after the last chunk is reported instead of silently ignored.
// - `buffers[0].uri` absent means the GLB BIN chunk; data-URI buffers are decoded so
//   `.gltf` inputs and `.glb` inputs share one code path.

import { Buffer } from 'node:buffer';

/** Magic value of a binary glTF container: ASCII "glTF". */
export const GLB_MAGIC = 0x46546c67;
/** JSON chunk type: ASCII "JSON" little-endian. */
export const GLB_CHUNK_JSON = 0x4e4f534a;
/** Binary chunk type: ASCII "BIN\0" little-endian. */
export const GLB_CHUNK_BIN = 0x004e4942;

// --- glTF JSON document model -------------------------------------------------
// Only fields this pipeline reads or writes are typed; unknown fields are allowed and
// preserved verbatim on round-trip via the index signature.

export type GltfAsset = { version: string; generator?: string; copyright?: string };

export type GltfBuffer = {
    uri?: string;
    byteLength: number;
    name?: string;
};

export type GltfBufferView = {
    buffer: number;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
    target?: number;
    name?: string;
};

export type GltfAccessor = {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT2' | 'MAT3' | 'MAT4';
    max?: number[];
    min?: number[];
    sparse?: unknown;
    name?: string;
};

export type GltfImage = {
    uri?: string;
    mimeType?: string;
    bufferView?: number;
    name?: string;
};

export type GltfTexture = {
    sampler?: number;
    source?: number;
    name?: string;
};

export type GltfSampler = {
    magFilter?: number;
    minFilter?: number;
    wrapS?: number;
    wrapT?: number;
    name?: string;
};

export type GltfTextureInfo = {
    index: number;
    texCoord?: number;
    extensions?: Record<string, unknown>;
};

export type GltfMaterial = {
    name?: string;
    pbrMetallicRoughness?: {
        baseColorFactor?: number[];
        baseColorTexture?: GltfTextureInfo;
        metallicFactor?: number;
        roughnessFactor?: number;
        metallicRoughnessTexture?: GltfTextureInfo;
    };
    normalTexture?: GltfTextureInfo & { scale?: number };
    occlusionTexture?: GltfTextureInfo & { strength?: number };
    emissiveTexture?: GltfTextureInfo;
    emissiveFactor?: number[];
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    alphaCutoff?: number;
    doubleSided?: boolean;
    extensions?: Record<string, unknown>;
};

export type GltfPrimitive = {
    attributes: Record<string, number>;
    indices?: number;
    material?: number;
    mode?: number;
    targets?: Record<string, number>[];
    extensions?: Record<string, unknown>;
};

export type GltfMesh = {
    name?: string;
    primitives: GltfPrimitive[];
    weights?: number[];
};

export type GltfNode = {
    name?: string;
    children?: number[];
    mesh?: number;
    skin?: number;
    camera?: number;
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    weights?: number[];
    extensions?: Record<string, unknown>;
};

export type GltfScene = { name?: string; nodes?: number[] };

export type GltfAnimationSampler = {
    input: number;
    output: number;
    interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
};

export type GltfAnimationChannel = {
    sampler: number;
    target: { node?: number; path: 'translation' | 'rotation' | 'scale' | 'weights'; extensions?: Record<string, unknown> };
};

export type GltfAnimation = {
    name?: string;
    channels: GltfAnimationChannel[];
    samplers: GltfAnimationSampler[];
    extensions?: Record<string, unknown>;
};

export type GltfSkin = {
    name?: string;
    joints: number[];
    inverseBindMatrices?: number;
    skeleton?: number;
};

export type GltfJson = {
    asset: GltfAsset;
    scene?: number;
    scenes?: GltfScene[];
    nodes?: GltfNode[];
    meshes?: GltfMesh[];
    materials?: GltfMaterial[];
    accessors?: GltfAccessor[];
    bufferViews?: GltfBufferView[];
    buffers?: GltfBuffer[];
    images?: GltfImage[];
    textures?: GltfTexture[];
    samplers?: GltfSampler[];
    animations?: GltfAnimation[];
    skins?: GltfSkin[];
    // A camera array is allowed by the spec but never allowed in our authored output;
    // typed here so the validator can detect and report it rather than crash.
    cameras?: Record<string, unknown>[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
    [key: string]: unknown;
};

/** Parsed container: JSON document plus the decoded binary payload (if any). */
export type GlbDocument = {
    json: GltfJson;
    bin: Uint8Array | null;
    /** Non-fatal container observations, surfaced in validation output. */
    notes: string[];
};

/** Read a little-endian uint32 at byte offset. */
function readUint32(data: Uint8Array, offset: number): number {
    return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true);
}

/** Decode a `data:` URI payload (base64 only; plain percent-encoded data URIs are not emitted by exporters we accept). */
export function decodeDataUri(uri: string): Uint8Array {
    const comma = uri.indexOf(',');
    if (!uri.startsWith('data:') || comma < 0) {
        throw new Error(`decodeDataUri: not a data URI: ${uri.slice(0, 32)}…`);
    }
    const header = uri.slice(5, comma);
    if (!header.includes('base64')) {
        throw new Error(`decodeDataUri: only base64 payloads are supported (header "${header}")`);
    }
    return Buffer.from(uri.slice(comma + 1), 'base64');
}

/**
 * Parse a GLB (or a bare JSON `.gltf`) file.
 *
 * GLB: 12-byte header + chunks. A `.gltf` JSON file is accepted too so the same
 * inspector can audit textures-only exports during intermediate steps.
 */
export function parseGlb(data: Uint8Array): GlbDocument {
    const notes: string[] = [];

    // Bare JSON glTF: first non-whitespace byte is `{`.
    const firstByte = data.find((byte) => byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09);
    if (firstByte === 0x7b) {
        const text = new TextDecoder('utf-8').decode(data);
        return { json: JSON.parse(text) as GltfJson, bin: null, notes: ['input was JSON .gltf, not GLB'] };
    }

    if (data.byteLength < 20) {
        throw new Error(`parseGlb: file too small for a GLB header (${data.byteLength} bytes)`);
    }
    const magic = readUint32(data, 0);
    if (magic !== GLB_MAGIC) {
        throw new Error(`parseGlb: bad magic 0x${magic.toString(16)} (expected 0x46546c67 "glTF")`);
    }
    const version = readUint32(data, 4);
    if (version !== 2) {
        throw new Error(`parseGlb: unsupported container version ${version}`);
    }
    const declaredLength = readUint32(data, 8);
    if (declaredLength !== data.byteLength) {
        // A mismatch is a real defect for assets we ship; keep it as a note so the
        // validator can fail the specific check while still letting us inspect content.
        notes.push(`GLB header length ${declaredLength} != file size ${data.byteLength}`);
    }

    let offset = 12;
    let jsonChunk: Uint8Array | null = null;
    let binChunk: Uint8Array | null = null;

    while (offset + 8 <= data.byteLength) {
        const chunkLength = readUint32(data, offset);
        const chunkType = readUint32(data, offset + 4);
        const chunkStart = offset + 8;
        if (chunkStart + chunkLength > data.byteLength) {
            throw new Error(
                `parseGlb: chunk at ${offset} declares ${chunkLength} bytes but only ${data.byteLength - chunkStart} remain`,
            );
        }
        const chunk = data.subarray(chunkStart, chunkStart + chunkLength);
        if (chunkType === GLB_CHUNK_JSON) {
            jsonChunk = chunk;
        } else if (chunkType === GLB_CHUNK_BIN) {
            binChunk = chunk;
        } else {
            notes.push(`unknown GLB chunk type 0x${chunkType.toString(16)} at ${offset} (length ${chunkLength})`);
        }
        // Chunks are 4-byte aligned; chunkLength already includes the padding.
        offset = chunkStart + chunkLength;
    }
    if (offset !== data.byteLength) {
        notes.push(`trailing ${data.byteLength - offset} bytes after last chunk`);
    }
    if (!jsonChunk) {
        throw new Error('parseGlb: no JSON chunk');
    }

    // Tolerate NUL or space padding before JSON.parse.
    let jsonText = new TextDecoder('utf-8').decode(jsonChunk);
    jsonText = jsonText.replace(/[\u0000\s]+$/u, '');
    const json = JSON.parse(jsonText) as GltfJson;

    // External buffers are not allowed for authoring output; data URIs are inlined so
    // every consumer only ever needs the single GLB file.
    if (json.buffers && json.buffers.length > 1) {
        notes.push(`document declares ${json.buffers.length} buffers (expected 1 for GLB)`);
    }

    return { json, bin: binChunk, notes };
}

/**
 * Resolve the byte payload of `buffers[index]`.
 *
 * GLB BIN chunk wins when `uri` is absent. Data URIs are decoded on demand. External
 * file URIs are rejected because the pipeline output must be self-contained.
 */
export function resolveBuffer(document: GlbDocument, index: number): Uint8Array {
    const buffer = document.json.buffers?.[index];
    if (!buffer) {
        throw new Error(`resolveBuffer: buffers[${index}] missing`);
    }
    if (buffer.uri === undefined) {
        if (!document.bin) {
            throw new Error(`resolveBuffer: buffers[${index}] has no uri and the container has no BIN chunk`);
        }
        return document.bin;
    }
    if (buffer.uri.startsWith('data:')) {
        return decodeDataUri(buffer.uri);
    }
    throw new Error(`resolveBuffer: external buffer uri is not supported: ${buffer.uri}`);
}

/** Pad a byte length up to the next multiple of 4. */
export function pad4(length: number): number {
    return (4 - (length % 4)) % 4;
}

/**
 * Serialise a document back to GLB.
 *
 * The BIN chunk is taken from `document.bin`; its length must cover the declared
 * `buffers[0].byteLength`. JSON is written compact (no pretty printing) to keep files
 * small, then padded with spaces; BIN is padded with zeros.
 */
export function serializeGlb(document: GlbDocument): Uint8Array {
    const bin = document.bin ?? new Uint8Array(0);
    const jsonBytes = new TextEncoder().encode(JSON.stringify(document.json));
    const jsonPad = pad4(jsonBytes.byteLength);
    const binPad = pad4(bin.byteLength);

    const totalLength = 12 + 8 + jsonBytes.byteLength + jsonPad + (bin.byteLength > 0 ? 8 + bin.byteLength + binPad : 0);
    const out = new Uint8Array(totalLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, GLB_MAGIC, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, totalLength, true);

    view.setUint32(12, jsonBytes.byteLength + jsonPad, true);
    view.setUint32(16, GLB_CHUNK_JSON, true);
    out.set(jsonBytes, 20);
    // JSON padding must be spaces (0x20) per spec.
    out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonBytes.byteLength + jsonPad);

    if (bin.byteLength > 0) {
        const binChunkStart = 20 + jsonBytes.byteLength + jsonPad;
        view.setUint32(binChunkStart, bin.byteLength + binPad, true);
        view.setUint32(binChunkStart + 4, GLB_CHUNK_BIN, true);
        out.set(bin, binChunkStart + 8);
        // BIN padding must be zeros (already zero-initialised by `new Uint8Array`).
    }
    return out;
}

/** Walk the node hierarchy and return parent links (index → parent index, or -1). */
export function nodeParents(json: GltfJson): number[] {
    const parents = new Array<number>(json.nodes?.length ?? 0).fill(-1);
    (json.nodes ?? []).forEach((node, index) => {
        for (const child of node.children ?? []) {
            parents[child] = index;
        }
    });
    return parents;
}

/** Depth-first node traversal order starting from scene roots. */
export function nodeTraversalOrder(json: GltfJson, sceneIndex = json.scene ?? 0): number[] {
    const scene = json.scenes?.[sceneIndex];
    const order: number[] = [];
    const visit = (index: number): void => {
        order.push(index);
        for (const child of json.nodes?.[index]?.children ?? []) visit(child);
    };
    for (const root of scene?.nodes ?? []) visit(root);
    return order;
}
