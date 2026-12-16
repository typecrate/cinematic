/**
 * GLB byte-level inspector and structural verifier.
 *
 * This is the tracked version of the T21 scratch inspector. It parses the GLB
 * container directly (JSON + BIN chunks) instead of trusting the Blender scene,
 * so the evidence describes the shipped bytes: mesh/node names, skin joints,
 * influence bounds, UVs/tangents, PBR slots, embedded image dimensions, local
 * bounds and the head/body/debug-combined partition.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { assert, sha256Buffer, sha256File } from './util';
import type { Recipe } from './config';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

type Accessor = {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
};
type BufferView = { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; name?: string };
type Image = { name?: string; mimeType?: string; bufferView?: number; uri?: string };
type Texture = { sampler?: number; source?: number; name?: string };
type Material = {
    name?: string;
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    alphaCutoff?: number;
    doubleSided?: boolean;
    pbrMetallicRoughness?: {
        baseColorFactor?: number[];
        baseColorTexture?: { index: number; texCoord?: number };
        metallicFactor?: number;
        roughnessFactor?: number;
        metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number; scale?: number };
    occlusionTexture?: { index: number; strength?: number };
    extensions?: Record<string, unknown>;
};
type Primitive = { attributes: Record<string, number>; indices?: number; material?: number; mode?: number; targets?: Array<Record<string, number>> };
type Mesh = { name?: string; primitives: Primitive[]; weights?: number[] };
type Skin = { name?: string; joints: number[]; skeleton?: number; inverseBindMatrices?: number };
type Node = {
    name?: string;
    mesh?: number;
    skin?: number;
    children?: number[];
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    camera?: number;
};
type Gltf = {
    asset: { version: string; generator?: string };
    scene?: number;
    scenes?: Array<{ name?: string; nodes?: number[] }>;
    nodes?: Node[];
    meshes?: Mesh[];
    skins?: Skin[];
    materials?: Material[];
    textures?: Texture[];
    images?: Image[];
    samplers?: Array<Record<string, unknown>>;
    accessors?: Accessor[];
    bufferViews?: BufferView[];
    buffers?: Array<{ byteLength: number; uri?: string }>;
    cameras?: unknown[];
    animations?: Animation[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
};

type Animation = {
    name?: string;
    channels: Array<{ sampler: number; target: { node?: number; path: string } }>;
    samplers: Array<{ input: number; output: number; interpolation?: string }>;
};

type Vec3 = [number, number, number];
type Mat4 = number[];

/**
 * Per-component animation contract (T34). Every component of a variant is exported
 * from one armature with one NLA track per clip, so each file must carry exactly
 * this ordered clip list with these durations.
 */
export type AnimationExpectation = {
    clips: Array<{ name: string; durationS: number; loop: boolean }>;
    rootBone: string;
    /** The one bone allowed to carry a varying translation (root bob/sway). */
    pelvisBone: string;
    requireAll: boolean;
};

export type AnimationRow = {
    index: number;
    name: string;
    durationS: number;
    channels: number;
    samplers: number;
    paths: string[];
    firstTimeS: number;
    lastTimeS: number;
    targets: string[];
    jointChannels: { rotation: number; translation: number; scale: number };
    rootAnimated: boolean;
    /** Largest first-vs-last-keyframe quaternion angle (deg) over all rotation channels. */
    loopSeamDeg: number;
    /** Largest first-vs-last translation delta (metres) over all translation channels. */
    translationSeamM: number;
    /** True when every sampler input/output value is finite. */
    finite: boolean;
    /**
     * Translation channels whose value actually changes over the clip. Forced
     * sampling writes a constant translation for every bone (the bind offset); only
     * the pelvis is allowed to vary, which is the copied bob/sway.
     */
    varyingTranslationTargets: string[];
};

export type ImageRow = {
    index: number;
    name: string;
    mimeType: string;
    bytes: number;
    width: number;
    height: number;
    bitDepth?: number;
    colorType?: number;
    sha256: string;
};

export type MeshRow = {
    meshIndex: number;
    name: string;
    nodeNames: string[];
    skins: Array<number | null>;
    primitives: Array<{
        primitiveIndex: number;
        material: string | null;
        materialIndex: number | null;
        attributes: string[];
        vertexCount: number;
        indexCount: number | null;
        triangles: number | null;
        hasJoints1: boolean;
        weightStats: {
            minInfluences: number;
            maxInfluences: number;
            minSum: number;
            maxSum: number;
            badJoint: number;
        } | null;
        bounds: { min: Vec3; max: Vec3 } | null;
    }>;
};

export type GlbReport = {
    path: string;
    component: string;
    file: { bytes: number; sha256: string; chunks: Array<{ type: number; length: number }> };
    asset: { version: string; generator?: string };
    extensionsUsed: string[];
    extensionsRequired: string[];
    counts: Record<string, number>;
    hierarchy: string[];
    rootNodes: string[];
    rootNodeIsIdentity: boolean;
    worldBounds: { min: Vec3; max: Vec3 };
    height: number;
    meshes: MeshRow[];
    nodes: Array<{
        index: number;
        name: string;
        mesh: number | null;
        skin: number | null;
        parent: string | null;
        transform: { translation: number[] | null; rotation: number[] | null; scale: number[] | null; matrix: boolean };
    }>;
    skins: Array<{
        name: string | null;
        joints: number;
        jointNames: string[];
        skeleton: string | null;
        inverseBindMatricesCount: number | null;
        ibmSha256: string | null;
    }>;
    materials: Array<{
        index: number;
        name: string;
        alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
        alphaCutoff: number | null;
        doubleSided: boolean;
        baseColorTexture: string | null;
        baseColorTextureIndex: number | null;
        metallicRoughnessTexture: string | null;
        metallicRoughnessTextureIndex: number | null;
        normalTexture: string | null;
        normalTextureIndex: number | null;
        normalScale: number | null;
        occlusionTexture: string | null;
        occlusionTextureIndex: number | null;
        metallicFactor: number;
        roughnessFactor: number;
    }>;
    textures: Array<{ index: number; name: string; source: number | null; image: string | null }>;
    images: ImageRow[];
    embeddedTextureBytes: number;
    vramBytesUncompressed: number;
    bufferBytes: number[];
    totals: { vertices: number; triangles: number };
    /** Parsed animation clips (T34); empty for an unanimated component. */
    animations: AnimationRow[];
    /**
     * Geometry-only fingerprint: for every mesh (sorted by name) and material, the
     * multiset of its triangles as sorted rounded position triples. Blender's glTF
     * exporter splits vertices differently across identical runs (parallel normal
     * computation can flip tangent-space seams by one ULP), so byte hashes are not
     * stable for armour-bearing files; this fingerprint is. Repeat builds must
     * produce the same structuralSha256.
     */
    structuralSha256: string;
    /**
     * Same triangle/multiset fingerprint at 1 mm precision. The 0.1 mm fingerprint
     * is sensitive to last-bit BVH/float differences between hosts (the T26 set was
     * certified on one machine), while 1 mm still catches any real geometry change.
     * This is the fingerprint used to compare a fresh build with the published set.
     */
    coarseStructuralSha256: string;
};


/**
 * Canonicalize the TANGENT accessors written by Blender's glTF exporter.
 *
 * Blender's tangent generator is parallel and produced one-ULP differences in
 * `KnightBase_Body` tangents across two identical runs (the JSON was identical;
 * only three float pairs in the TANGENT bufferView moved). Rounding tangent
 * components to 1e-2 makes the GLB byte-deterministic without a material visual
 * change (the observed run-to-run drift reached one 1e-3 step on cut-neck
 * tangents). Positions, normals, UVs and weights are untouched.
 */
export function canonicalizeGlbTangents(path: string): { accessors: number; components: number; decimals: number } {
    const { bytes, gltf, bin } = parseGlb(path);
    const tangentAccessors = new Set<number>();
    for (const mesh of gltf.meshes ?? []) {
        for (const primitive of mesh.primitives) {
            if (primitive.attributes.TANGENT !== undefined) tangentAccessors.add(primitive.attributes.TANGENT);
        }
    }
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const decimals = 100;
    let components = 0;
    for (const accessorIndex of tangentAccessors) {
        const accessor = gltf.accessors?.[accessorIndex];
        assert(accessor !== undefined, `tangent accessor ${accessorIndex} missing`);
        assert(accessor.componentType === 5126, `tangent accessor ${accessorIndex} is not FLOAT`);
        assert(accessor.type === 'VEC4', `tangent accessor ${accessorIndex} is not VEC4`);
        assert(accessor.bufferView !== undefined, `tangent accessor ${accessorIndex} has no bufferView`);
        const bufferView = gltf.bufferViews?.[accessor.bufferView];
        assert(bufferView !== undefined, `tangent bufferView ${accessor.bufferView} missing`);
        const stride = bufferView.byteStride ?? 16;
        const base = (bin.byteOffset - bytes.byteOffset) + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        for (let index = 0; index < accessor.count; index += 1) {
            for (let component = 0; component < 4; component += 1) {
                const at = base + index * stride + component * 4;
                const value = data.getFloat32(at, true);
                data.setFloat32(at, Math.round(value * decimals) / decimals, true);
                components += 1;
            }
        }
    }
    writeFileSync(path, bytes);
    return { accessors: tangentAccessors.size, components, decimals: 2 };
}

/**
 * Rebuild a GLB with a new JSON chunk and the original BIN chunk untouched.
 * The JSON chunk is padded with spaces to a 4-byte boundary (glTF spec) and the
 * container header length is recomputed, so a post-processed file stays valid.
 */
function writeJsonChunk(path: string, gltf: Gltf, bin: Buffer): void {
    const json = Buffer.from(JSON.stringify(gltf), 'utf8');
    const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
    const binPadded = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4, 0)]);
    const total = 12 + 8 + padded.length + 8 + binPadded.length;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(GLB_MAGIC, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(total, 8);
    const jsonHeader = Buffer.alloc(8);
    jsonHeader.writeUInt32LE(padded.length, 0);
    jsonHeader.writeUInt32LE(CHUNK_JSON, 4);
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(binPadded.length, 0);
    binHeader.writeUInt32LE(CHUNK_BIN, 4);
    writeFileSync(path, Buffer.concat([header, jsonHeader, padded, binHeader, binPadded]));
}

/**
 * Enforce the assembly animation contract on a GLB's channel list (T34).
 *
 * Blender's forced per-frame sampling writes translation+rotation+scale for every
 * bone, including the object/root bone. The contract is:
 *   - no scale channels (scale is constant 1 and retarget never touches it);
 *   - no channel may target the root bone, so the assembly keeps an identity,
 *     unanimated root and the character cannot drift at the object level.
 * Only channels are removed; the samplers/accessors stay in the buffer because
 * re-indexing accessors would risk corrupting the skin, and glTF permits unused
 * accessors (a few kB per file).
 */
export function stripAnimationChannels(path: string, rootNodeName: string): { animations: number; removedScaleChannels: number; removedRootChannels: number } {
    const { gltf, bin } = parseGlb(path);
    const animations = gltf.animations ?? [];
    const nodes = gltf.nodes ?? [];
    let removedScale = 0;
    let removedRoot = 0;
    for (const animation of animations) {
        const before = animation.channels.length;
        animation.channels = animation.channels.filter((channel) => {
            const name = channel.target.node === undefined ? '' : nodes[channel.target.node]?.name ?? '';
            if (channel.target.path === 'scale') {
                removedScale += 1;
                return false;
            }
            if (name === rootNodeName) {
                removedRoot += 1;
                return false;
            }
            return true;
        });
        if (before === animation.channels.length) continue;
    }
    if (removedScale + removedRoot > 0) writeJsonChunk(path, gltf, bin);
    return { animations: animations.length, removedScaleChannels: removedScale, removedRootChannels: removedRoot };
}

function quaternionAngleDegrees(a: number[], b: number[]): number {
    // glTF stores quaternions as (x, y, z, w); the angle between two orientations
    // is 2*acos(|dot|), which is stable for the near-identical seam quaternions.
    const dot = Math.abs((a[0] ?? 0) * (b[0] ?? 0) + (a[1] ?? 0) * (b[1] ?? 0) + (a[2] ?? 0) * (b[2] ?? 0) + (a[3] ?? 1) * (b[3] ?? 1));
    return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI;
}

/** Parse and measure one GLB's animation clips without trusting the exporter. */
function readAnimations(gltf: Gltf, bin: Buffer, nodes: Node[]): AnimationRow[] {
    return (gltf.animations ?? []).map((animation, index) => {
        const rotationChannels = animation.channels.filter((channel) => channel.target.path === 'rotation');
        const translationChannels = animation.channels.filter((channel) => channel.target.path === 'translation');
        const scaleChannels = animation.channels.filter((channel) => channel.target.path === 'scale');
        const nodeName = (nodeIndex: number | undefined): string => (nodeIndex === undefined ? '<none>' : nodes[nodeIndex]?.name ?? `node${nodeIndex}`);
        let duration = 0;
        let first = Number.POSITIVE_INFINITY;
        let finite = true;
        const targets = new Set<string>();
        for (const channel of animation.channels) {
            targets.add(nodeName(channel.target.node));
            const sampler = animation.samplers[channel.sampler];
            if (sampler === undefined) continue;
            const times = readAccessor(gltf, bin, sampler.input);
            const values = readAccessor(gltf, bin, sampler.output);
            if (times.length > 0) {
                first = Math.min(first, times[0][0] ?? 0);
                duration = Math.max(duration, times[times.length - 1][0] ?? 0);
            }
            for (const row of values) {
                for (const value of row) if (!Number.isFinite(value)) finite = false;
            }
        }
        let seam = 0;
        for (const channel of rotationChannels) {
            const sampler = animation.samplers[channel.sampler];
            if (sampler === undefined) continue;
            const values = readAccessor(gltf, bin, sampler.output);
            if (values.length < 2) continue;
            seam = Math.max(seam, quaternionAngleDegrees(values[0], values[values.length - 1]));
        }
        let translationSeam = 0;
        const varyingTranslationTargets = new Set<string>();
        for (const channel of translationChannels) {
            const sampler = animation.samplers[channel.sampler];
            if (sampler === undefined) continue;
            const values = readAccessor(gltf, bin, sampler.output);
            if (values.length < 2) continue;
            const a = values[0];
            const b = values[values.length - 1];
            translationSeam = Math.max(translationSeam, Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0)));
            const base = values[0];
            const varies = values.some((row) => Math.abs((row[0] ?? 0) - (base[0] ?? 0)) > 1e-5 || Math.abs((row[1] ?? 0) - (base[1] ?? 0)) > 1e-5 || Math.abs((row[2] ?? 0) - (base[2] ?? 0)) > 1e-5);
            if (varies) varyingTranslationTargets.add(nodeName(channel.target.node));
        }
        return {
            index,
            name: animation.name ?? `animation${index}`,
            durationS: Number(duration.toFixed(6)),
            channels: animation.channels.length,
            samplers: animation.samplers.length,
            paths: [...new Set(animation.channels.map((channel) => channel.target.path))].sort(),
            firstTimeS: Number((Number.isFinite(first) ? first : 0).toFixed(6)),
            lastTimeS: Number(duration.toFixed(6)),
            targets: [...targets],
            jointChannels: { rotation: rotationChannels.length, translation: translationChannels.length, scale: scaleChannels.length },
            rootAnimated: targets.has('Root'),
            loopSeamDeg: Number(seam.toFixed(5)),
            translationSeamM: Number(translationSeam.toFixed(6)),
            finite,
            varyingTranslationTargets: [...varyingTranslationTargets].sort()
        };
    });
}

function assertComponent(condition: unknown, component: string, message: string): asserts condition {
    if (!condition) throw new Error(`[${component}] ${message}`);
}

// --- Container parse ---------------------------------------------------------
export function parseGlb(path: string): { bytes: Buffer; gltf: Gltf; bin: Buffer; chunks: Array<{ type: number; length: number }> } {
    const bytes = readFileSync(path);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert(view.getUint32(0, true) === GLB_MAGIC, `${path}: not a GLB (bad magic)`);
    assert(view.getUint32(4, true) === 2, `${path}: GLB version is not 2`);
    assert(view.getUint32(8, true) === bytes.length, `${path}: declared length does not match file size`);
    let offset = 12;
    let gltf: Gltf | null = null;
    let bin: Buffer | null = null;
    const chunks: Array<{ type: number; length: number }> = [];
    while (offset < bytes.length) {
        const length = view.getUint32(offset, true);
        const type = view.getUint32(offset + 4, true);
        const start = offset + 8;
        chunks.push({ type, length });
        if (type === CHUNK_JSON) gltf = JSON.parse(bytes.toString('utf8', start, start + length)) as Gltf;
        if (type === CHUNK_BIN) bin = bytes.subarray(start, start + length);
        offset = start + length;
    }
    assert(gltf !== null, `${path}: no JSON chunk`);
    assert(bin !== null, `${path}: no BIN chunk`);
    return { bytes, gltf, bin, chunks };
}

function readAccessor(gltf: Gltf, bin: Buffer, index: number): number[][] {
    const accessor = gltf.accessors?.[index];
    assert(accessor !== undefined, `accessor ${index} missing`);
    assert(accessor.bufferView !== undefined, `accessor ${index} has no bufferView`);
    const bufferView = gltf.bufferViews?.[accessor.bufferView];
    assert(bufferView !== undefined, `bufferView ${accessor.bufferView} missing`);
    const components = TYPE_COMPONENTS[accessor.type];
    const componentBytes = COMPONENT_BYTES[accessor.componentType];
    assert(components !== undefined && componentBytes !== undefined, `unsupported accessor ${index}`);
    const elementBytes = components * componentBytes;
    const stride = bufferView.byteStride ?? elementBytes;
    const base = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const rows: number[][] = [];
    for (let element = 0; element < accessor.count; element += 1) {
        const rowStart = base + element * stride;
        const row: number[] = [];
        for (let component = 0; component < components; component += 1) {
            const at = rowStart + component * componentBytes;
            const type = accessor.componentType;
            if (type === 5126) row.push(data.getFloat32(at, true));
            else if (type === 5121) row.push(data.getUint8(at));
            else if (type === 5123) row.push(data.getUint16(at, true));
            else if (type === 5125) row.push(data.getUint32(at, true));
            else if (type === 5120) row.push(data.getInt8(at));
            else if (type === 5122) row.push(data.getInt16(at, true));
            else throw new Error(`component type ${type}`);
        }
        rows.push(row);
    }
    return rows;
}

function imageInfo(gltf: Gltf, bin: Buffer, bufferViewIndex: number): Omit<ImageRow, 'index' | 'name'> {
    const bufferView = gltf.bufferViews?.[bufferViewIndex];
    assert(bufferView !== undefined, `image bufferView ${bufferViewIndex} missing`);
    const start = bufferView.byteOffset ?? 0;
    const data = bin.subarray(start, start + bufferView.byteLength);
    const sha256 = sha256Buffer(data);
    const isPng = data[0] === 0x89 && data.toString('ascii', 1, 4) === 'PNG';
    if (isPng) {
        return {
            mimeType: 'image/png',
            bytes: data.length,
            width: data.readUInt32BE(16),
            height: data.readUInt32BE(20),
            bitDepth: data.readUInt8(24),
            colorType: data.readUInt8(25),
            sha256
        };
    }
    const isJpeg = data[0] === 0xff && data[1] === 0xd8;
    if (isJpeg) {
        let at = 2;
        while (at < data.length) {
            if (data[at] !== 0xff) {
                at += 1;
                continue;
            }
            const marker = data[at + 1] ?? 0;
            const length = data.readUInt16BE(at + 2);
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
                return {
                    mimeType: 'image/jpeg',
                    bytes: data.length,
                    height: data.readUInt16BE(at + 5),
                    width: data.readUInt16BE(at + 7),
                    sha256
                };
            }
            at += 2 + length;
        }
        throw new Error('JPEG SOF marker not found');
    }
    throw new Error(`unrecognized embedded image: ${data.subarray(0, 8).toString('hex')}`);
}

function identity(): Mat4 {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}
function multiply(a: Mat4, b: Mat4): Mat4 {
    const out = new Array<number>(16).fill(0);
    for (let column = 0; column < 4; column += 1) {
        for (let row = 0; row < 4; row += 1) {
            let sum = 0;
            for (let k = 0; k < 4; k += 1) sum += (a[k * 4 + row] ?? 0) * (b[column * 4 + k] ?? 0);
            out[column * 4 + row] = sum;
        }
    }
    return out;
}
function fromTrs(node: Node): Mat4 {
    if (node.matrix !== undefined) return node.matrix;
    const [tx, ty, tz] = node.translation ?? [0, 0, 0];
    const [qx, qy, qz, qw] = node.rotation ?? [0, 0, 0, 1];
    const [sx, sy, sz] = node.scale ?? [1, 1, 1];
    const xx = qx * qx;
    const yy = qy * qy;
    const zz = qz * qz;
    const xy = qx * qy;
    const xz = qx * qz;
    const yz = qy * qz;
    const wx = qw * qx;
    const wy = qw * qy;
    const wz = qw * qz;
    return [
        (1 - 2 * (yy + zz)) * sx,
        2 * (xy + wz) * sx,
        2 * (xz - wy) * sx,
        0,
        2 * (xy - wz) * sy,
        (1 - 2 * (xx + zz)) * sy,
        2 * (yz + wx) * sy,
        0,
        2 * (xz + wy) * sz,
        2 * (yz - wx) * sz,
        (1 - 2 * (xx + yy)) * sz,
        0,
        tx,
        ty,
        tz,
        1
    ];
}
function worldMatrices(gltf: Gltf): Mat4[] {
    const nodes = gltf.nodes ?? [];
    const matrices: Mat4[] = nodes.map(() => identity());
    const parentOf = new Map<number, number>();
    nodes.forEach((node, index) => node.children?.forEach((child) => parentOf.set(child, index)));
    const resolve = (index: number): Mat4 => {
        const parent = parentOf.get(index);
        matrices[index] = parent === undefined ? fromTrs(nodes[index]) : multiply(resolve(parent), fromTrs(nodes[index]));
        return matrices[index];
    };
    nodes.forEach((_, index) => resolve(index));
    return matrices;
}
function transformPoint(matrix: Mat4, point: Vec3): Vec3 {
    const [x, y, z] = point;
    return [
        (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]),
        (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]),
        (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14])
    ];
}
function bufferViewHash(gltf: Gltf, bin: Buffer, accessorIndex: number | undefined): string | null {
    if (accessorIndex === undefined) return null;
    const accessor = gltf.accessors?.[accessorIndex];
    if (accessor?.bufferView === undefined) return null;
    const bufferView = gltf.bufferViews?.[accessor.bufferView];
    if (bufferView === undefined) return null;
    const start = bufferView.byteOffset ?? 0;
    return sha256Buffer(bin.subarray(start, start + bufferView.byteLength));
}

function isIdentityNode(node: Node | undefined): boolean {
    if (node === undefined) return false;
    if (node.matrix !== undefined) return node.matrix.every((value, index) => Math.abs(value - identity()[index]) < 1e-6);
    const t = node.translation ?? [0, 0, 0];
    const r = node.rotation ?? [0, 0, 0, 1];
    const s = node.scale ?? [1, 1, 1];
    return (
        t.every((value) => Math.abs(value) < 1e-6) &&
        Math.abs(r[0] ?? 0) < 1e-6 &&
        Math.abs(r[1] ?? 0) < 1e-6 &&
        Math.abs(r[2] ?? 0) < 1e-6 &&
        Math.abs((r[3] ?? 1) - 1) < 1e-6 &&
        s.every((value) => Math.abs(value - 1) < 1e-6)
    );
}

function structuralFingerprint(gltf: Gltf, bin: Buffer, decimals = 10000): string {
    const hash = createHash('sha256');
    const meshes = [...(gltf.meshes ?? [])].sort((left, right) => (left.name ?? '').localeCompare(right.name ?? ''));
    for (const mesh of meshes) {
        hash.update(mesh.name ?? '');
        const triangles: string[] = [];
        for (const primitive of mesh.primitives) {
            const positionIndex = primitive.attributes['POSITION'];
            if (positionIndex === undefined || primitive.indices === undefined) continue;
            const positions = readAccessor(gltf, bin, positionIndex);
            const indices = readAccessor(gltf, bin, primitive.indices);
            // T54: the fingerprint tags each triangle with its material NAME. A capped
            // component exports `<Material>@<cap>` clones, which is a texture-size change
            // and must not read as a geometry change when the published set is compared.
            const rawMaterial = primitive.material !== undefined ? gltf.materials?.[primitive.material]?.name ?? '' : '';
            const material = rawMaterial.replace(/@\d+$/, '');
            for (let at = 0; at + 2 < indices.length; at += 3) {
                const corners = [indices[at][0], indices[at + 1][0], indices[at + 2][0]].map((index) => {
                    const point = positions[index];
                    return [Math.round(point[0] * decimals) / decimals, Math.round(point[1] * decimals) / decimals, Math.round(point[2] * decimals) / decimals];
                });
                corners.sort((left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]);
                triangles.push(`${material}|${JSON.stringify(corners)}`);
            }
        }
        triangles.sort();
        for (const triangle of triangles) hash.update(triangle);
    }
    return hash.digest('hex');
}

/**
 * Inspect one component GLB. `component` is the recipe component name; the
 * assertions below are deliberately component-aware: a head-only GLB is allowed
 * to start at the neck and extend down the long hair, while the combined base
 * must have feet at y=0 and a ~1.7 m height.
 */
export function inspectGlb(path: string, recipe: Recipe, component: string, options: { animation?: AnimationExpectation } = {}): GlbReport {
    const { bytes, gltf, bin, chunks } = parseGlb(path);
    const nodes = gltf.nodes ?? [];
    const world = worldMatrices(gltf);
    const skins = gltf.skins ?? [];
    const meshes = gltf.meshes ?? [];
    const materials = gltf.materials ?? [];
    const expectedMeshes = recipe.components[component]?.nodes;
    assertComponent(expectedMeshes !== undefined, component, `component ${component} is missing from recipe`);

    const imageRows: ImageRow[] = (gltf.images ?? []).map((image, index) => {
        assertComponent(image.bufferView !== undefined, component, `image ${index} is external (${image.uri ?? 'no uri'})`);
        return { index, name: image.name ?? `image${index}`, ...imageInfo(gltf, bin, image.bufferView) };
    });
    const textureRows = (gltf.textures ?? []).map((texture, index) => ({
        index,
        name: texture.name ?? `texture${index}`,
        source: texture.source ?? null,
        image: texture.source !== undefined ? imageRows.find((image) => image.index === texture.source)?.name ?? null : null
    }));

    const nodeParent = new Map<number, string>();
    nodes.forEach((node) => {
        for (const child of node.children ?? []) nodeParent.set(child, node.name ?? '');
    });

    const meshRows: MeshRow[] = meshes.map((mesh, meshIndex) => {
        const nodeIndices = nodes.map((node, index) => ({ node, index })).filter((entry) => entry.node.mesh === meshIndex);
        const primitives = mesh.primitives.map((primitive, primitiveIndex) => {
            const vertexCount = gltf.accessors?.[primitive.attributes['POSITION']]?.count ?? 0;
            const indexAccessor = primitive.indices !== undefined ? gltf.accessors?.[primitive.indices] : undefined;
            const triangles = primitive.mode === undefined || primitive.mode === 4 ? (indexAccessor?.count ?? vertexCount) / 3 : null;
            const weightsAccessor = primitive.attributes['WEIGHTS_0'];
            const jointsAccessor = primitive.attributes['JOINTS_0'];
            const weightStats =
                weightsAccessor === undefined || jointsAccessor === undefined
                    ? null
                    : (() => {
                          const weights = readAccessor(gltf, bin, weightsAccessor);
                          const joints = readAccessor(gltf, bin, jointsAccessor);
                          const jointCount = skins[0]?.joints.length ?? 0;
                          let minInfluences = 4;
                          let maxInfluences = 0;
                          let minSum = Number.POSITIVE_INFINITY;
                          let maxSum = Number.NEGATIVE_INFINITY;
                          let badJoint = 0;
                          for (let vertex = 0; vertex < weights.length; vertex += 1) {
                              const row = weights[vertex];
                              const nonzero = row.filter((value) => value > 0).length;
                              minInfluences = Math.min(minInfluences, nonzero);
                              maxInfluences = Math.max(maxInfluences, nonzero);
                              const sum = row.reduce((total, value) => total + value, 0);
                              minSum = Math.min(minSum, sum);
                              maxSum = Math.max(maxSum, sum);
                              for (const joint of joints[vertex] ?? []) if (joint >= jointCount) badJoint += 1;
                          }
                          return { minInfluences, maxInfluences, minSum, maxSum, badJoint };
                      })();
            const positionAccessor = gltf.accessors?.[primitive.attributes['POSITION']];
            const worldMatrix = nodeIndices[0] !== undefined ? world[nodeIndices[0].index] : identity();
            let bounds: { min: Vec3; max: Vec3 } | null = null;
            if (positionAccessor?.min !== undefined && positionAccessor.max !== undefined) {
                const corners: Vec3[] = [];
                for (const x of [positionAccessor.min[0], positionAccessor.max[0]])
                    for (const y of [positionAccessor.min[1], positionAccessor.max[1]])
                        for (const z of [positionAccessor.min[2], positionAccessor.max[2]]) corners.push(transformPoint(worldMatrix, [x, y, z]));
                bounds = {
                    min: [Math.min(...corners.map((corner) => corner[0])), Math.min(...corners.map((corner) => corner[1])), Math.min(...corners.map((corner) => corner[2]))],
                    max: [Math.max(...corners.map((corner) => corner[0])), Math.max(...corners.map((corner) => corner[1])), Math.max(...corners.map((corner) => corner[2]))]
                };
            }
            return {
                primitiveIndex,
                material: primitive.material !== undefined ? materials[primitive.material]?.name ?? `#${primitive.material}` : null,
                materialIndex: primitive.material ?? null,
                attributes: Object.keys(primitive.attributes ?? {}),
                vertexCount,
                indexCount: indexAccessor?.count ?? null,
                triangles,
                hasJoints1: 'JOINTS_1' in primitive.attributes || 'WEIGHTS_1' in primitive.attributes,
                weightStats,
                bounds
            };
        });
        return {
            meshIndex,
            name: mesh.name ?? `mesh${meshIndex}`,
            nodeNames: nodeIndices.map((entry) => entry.node.name ?? `node${entry.index}`),
            skins: nodeIndices.map((entry) => entry.node.skin ?? null),
            primitives
        };
    });

    const materialRows = materials.map((material, index) => {
        const base = material.pbrMetallicRoughness?.baseColorTexture;
        const metalRough = material.pbrMetallicRoughness?.metallicRoughnessTexture;
        const normal = material.normalTexture;
        const occlusion = material.occlusionTexture;
        return {
            index,
            name: material.name ?? `material${index}`,
            alphaMode: material.alphaMode ?? 'OPAQUE',
            alphaCutoff: material.alphaCutoff ?? null,
            doubleSided: material.doubleSided ?? false,
            baseColorTexture: base !== undefined ? textureRows[base.index]?.image ?? null : null,
            baseColorTextureIndex: base?.index ?? null,
            metallicRoughnessTexture: metalRough !== undefined ? textureRows[metalRough.index]?.image ?? null : null,
            metallicRoughnessTextureIndex: metalRough?.index ?? null,
            normalTexture: normal !== undefined ? textureRows[normal.index]?.image ?? null : null,
            normalTextureIndex: normal?.index ?? null,
            normalScale: normal?.scale ?? null,
            occlusionTexture: occlusion !== undefined ? textureRows[occlusion.index]?.image ?? null : null,
            occlusionTextureIndex: occlusion?.index ?? null,
            metallicFactor: material.pbrMetallicRoughness?.metallicFactor ?? 1,
            roughnessFactor: material.pbrMetallicRoughness?.roughnessFactor ?? 1
        };
    });

    const childNodes = new Set<number>();
    nodes.forEach((node) => node.children?.forEach((child) => childNodes.add(child)));
    const rootNodeIndices = nodes.map((_, index) => index).filter((index) => !childNodes.has(index));
    const hierarchy: string[] = [];
    const visit = (index: number, depth: number): void => {
        const node = nodes[index];
        hierarchy.push(
            `${'  '.repeat(depth)}${node.name ?? `node${index}`}${node.mesh !== undefined ? ` [mesh:${node.mesh}]` : ''}${node.skin !== undefined ? ` [skin:${node.skin}]` : ''}`
        );
        node.children?.forEach((child) => visit(child, depth + 1));
    };
    rootNodeIndices.forEach((index) => visit(index, 0));

    const allBounds = meshRows.flatMap((mesh) => mesh.primitives.map((primitive) => primitive.bounds)).filter((bounds): bounds is { min: Vec3; max: Vec3 } => bounds !== null);
    assertComponent(allBounds.length > 0, component, 'no primitive bounds');
    const worldBounds = {
        min: [0, 1, 2].map((axis) => Number(Math.min(...allBounds.map((bounds) => bounds.min[axis])).toFixed(6))) as Vec3,
        max: [0, 1, 2].map((axis) => Number(Math.max(...allBounds.map((bounds) => bounds.max[axis])).toFixed(6))) as Vec3
    };

    const skinRows = skins.map((skin) => ({
        name: skin.name ?? null,
        joints: skin.joints.length,
        jointNames: skin.joints.map((joint) => nodes[joint]?.name ?? `node${joint}`),
        skeleton: skin.skeleton !== undefined ? nodes[skin.skeleton]?.name ?? null : null,
        inverseBindMatricesCount: skin.inverseBindMatrices !== undefined ? gltf.accessors?.[skin.inverseBindMatrices]?.count ?? null : null,
        ibmSha256: bufferViewHash(gltf, bin, skin.inverseBindMatrices)
    }));

    const meshNodeNames = meshRows.flatMap((mesh) => mesh.nodeNames);
    const rootNode = rootNodeIndices.length === 1 ? nodes[rootNodeIndices[0]] : undefined;
    // Animation parsing is measurement, not trust: durations, channel paths, seam
    // angles and finiteness all come from the shipped accessor bytes.
    const animationRows = readAnimations(gltf, bin, nodes).map((row) => ({
        ...row,
        rootAnimated: row.targets.includes(options.animation?.rootBone ?? 'Root')
    }));

    const report: GlbReport = {
        path,
        component,
        file: { bytes: bytes.length, sha256: sha256File(path), chunks },
        asset: gltf.asset,
        extensionsUsed: gltf.extensionsUsed ?? [],
        extensionsRequired: gltf.extensionsRequired ?? [],
        counts: {
            scenes: gltf.scenes?.length ?? 0,
            nodes: nodes.length,
            meshes: meshes.length,
            skins: skins.length,
            materials: materials.length,
            textures: textureRows.length,
            images: imageRows.length,
            cameras: gltf.cameras?.length ?? 0,
            animations: animationRows.length
        },
        hierarchy,
        rootNodes: rootNodeIndices.map((index) => nodes[index]?.name ?? `node${index}`),
        rootNodeIsIdentity: isIdentityNode(rootNode),
        worldBounds,
        height: Number((worldBounds.max[1] - worldBounds.min[1]).toFixed(6)),
        meshes: meshRows,
        nodes: nodes.map((node, index) => ({
            index,
            name: node.name ?? `node${index}`,
            mesh: node.mesh ?? null,
            skin: node.skin ?? null,
            parent: nodeParent.get(index) ?? null,
            transform: {
                translation: node.translation ?? null,
                rotation: node.rotation ?? null,
                scale: node.scale ?? null,
                matrix: node.matrix !== undefined
            }
        })),
        skins: skinRows,
        materials: materialRows,
        textures: textureRows,
        images: imageRows,
        embeddedTextureBytes: imageRows.reduce((total, image) => total + image.bytes, 0),
        // Uncompressed RGBA8 + one third for a full mip chain. This is the number
        // that matters when a runtime uploads the embedded images to WebGL.
        vramBytesUncompressed: imageRows.reduce((total, image) => total + image.width * image.height * 4 * (4 / 3), 0),
        bufferBytes: (gltf.buffers ?? []).map((buffer) => buffer.byteLength),
        totals: {
            vertices: meshRows.reduce((total, mesh) => total + mesh.primitives.reduce((sum, primitive) => sum + primitive.vertexCount, 0), 0),
            triangles: meshRows.reduce((total, mesh) => total + mesh.primitives.reduce((sum, primitive) => sum + (primitive.triangles ?? 0), 0), 0)
        },
        structuralSha256: structuralFingerprint(gltf, bin),
        coarseStructuralSha256: structuralFingerprint(gltf, bin, 1000),
        animations: animationRows
    };

    // --- Assertions ----------------------------------------------------------
    assertComponent(gltf.asset.version === '2.0', component, `glTF version ${gltf.asset.version}`);
    assertComponent(report.counts.scenes === 1, component, `expected 1 scene, got ${report.counts.scenes}`);
    assertComponent(report.counts.cameras === 0, component, 'GLB contains cameras');
    // Animation contract (T34). A component either carries exactly the variant's
    // ordered clip list (all components of one person are exported from one NLA
    // track set) or no clips at all when the caller asks for a static set.
    const expectedAnimations = options.animation;
    if (expectedAnimations === undefined) {
        assertComponent(report.counts.animations === 0, component, 'GLB contains animations');
    } else {
        assertComponent(
            report.counts.animations === expectedAnimations.clips.length,
            component,
            `expected ${expectedAnimations.clips.length} animations, got ${report.counts.animations}`
        );
        const jointNames = new Set(report.skins[0]?.jointNames ?? []);
        for (const [index, clip] of expectedAnimations.clips.entries()) {
            const row = report.animations[index];
            assertComponent(row !== undefined, component, `animation ${index} missing`);
            assertComponent(row.name === clip.name, component, `animation ${index} is ${row.name}, expected ${clip.name}`);
            assertComponent(
                Math.abs(row.durationS - clip.durationS) <= 0.002,
                component,
                `animation ${row.name} duration ${row.durationS}s != ${clip.durationS}s`
            );
            assertComponent(row.channels > 0, component, `animation ${row.name} has no channels`);
            assertComponent(row.jointChannels.scale === 0, component, `animation ${row.name} still has ${row.jointChannels.scale} scale channels`);
            assertComponent(row.paths.every((path) => path === 'rotation' || path === 'translation'), component, `animation ${row.name} has path ${row.paths.join(',')}`);
            assertComponent(row.rootAnimated === false, component, `animation ${row.name} animates the root bone`);
            assertComponent(row.finite, component, `animation ${row.name} contains non-finite values`);
            assertComponent(Math.abs(row.firstTimeS) <= 0.002, component, `animation ${row.name} does not start at t=0 (${row.firstTimeS})`);
            assertComponent(
                Math.abs(row.lastTimeS - clip.durationS) <= 0.002,
                component,
                `animation ${row.name} ends at ${row.lastTimeS}s, expected ${clip.durationS}s`
            );
            if (clip.loop) {
                assertComponent(row.loopSeamDeg <= 0.7, component, `animation ${row.name} loop seam ${row.loopSeamDeg} deg > 0.7`);
            }
            // Complete bone coverage: every skin joint except the root must have a
            // rotation channel, otherwise a component would ship a partially posed
            // actor when the runtime starts the group.
            for (const joint of jointNames) {
                if (joint === expectedAnimations.rootBone) continue;
                assertComponent(
                    row.targets.includes(joint),
                    component,
                    `animation ${row.name} has no channel for joint ${joint}`
                );
            }
            // Only the pelvis may carry a varying translation (the copied bob/sway).
            // A varying translation on any other bone would mean bone offsets were
            // retargeted, which silently changes limb lengths between characters.
            const varyingTranslations = row.varyingTranslationTargets.filter((target) => target !== expectedAnimations.pelvisBone);
            assertComponent(
                varyingTranslations.length === 0,
                component,
                `animation ${row.name} translates ${varyingTranslations.join(',')} (only ${expectedAnimations.pelvisBone} may vary)`
            );
        }
    }
    assertComponent(!report.extensionsUsed.includes('KHR_lights_punctual'), component, 'GLB contains punctual lights');
    assertComponent(report.rootNodes.length === 1, component, `expected 1 root node, got ${report.rootNodes.join(', ')}`);
    const rootName = (recipe.prefix as string | undefined) ?? 'KnightBase';
    assertComponent(report.rootNodes[0] === rootName, component, `root node is ${report.rootNodes[0]}, expected ${rootName}`);
    assertComponent(report.rootNodeIsIdentity, component, 'root node transform is not identity');
    assertComponent(report.counts.skins === 1, component, `expected 1 skin, got ${report.counts.skins}`);
    assertComponent(report.skins[0].joints === recipe.character.rig.expectedJoints, component, `expected ${recipe.character.rig.expectedJoints} joints, got ${report.skins[0].joints}`);
    assertComponent(
        JSON.stringify(report.skins[0].jointNames) === JSON.stringify(recipe.character.rig.jointNames),
        component,
        'skin joint names differ from the pinned game_engine rig'
    );
    assertComponent(report.skins[0].inverseBindMatricesCount === recipe.character.rig.expectedJoints, component, 'inverse bind matrix count mismatch');
    assertComponent(report.skins[0].ibmSha256 !== null, component, 'no inverse bind matrix hash');

    const expectedSorted = [...expectedMeshes].sort();
    assertComponent(
        JSON.stringify([...meshNodeNames].sort()) === JSON.stringify(expectedSorted),
        component,
        `mesh nodes ${JSON.stringify([...meshNodeNames].sort())} != expected ${JSON.stringify(expectedSorted)}`
    );
    assertComponent(report.counts.meshes === expectedMeshes.length, component, `expected ${expectedMeshes.length} meshes, got ${report.counts.meshes}`);

    const forbidden = /helper|jointcube|genital|proxy|rig\.|helpergeometry|icosphere/i;
    for (const node of nodes) assertComponent(!forbidden.test(node.name ?? ''), component, `forbidden node name ${node.name}`);
    for (const mesh of meshes) assertComponent(!forbidden.test(mesh.name ?? ''), component, `forbidden mesh name ${mesh.name}`);
    for (const material of materials) assertComponent(!forbidden.test(material.name ?? ''), component, `forbidden material name ${material.name}`);

    const allowedAttributes = ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', 'JOINTS_0', 'WEIGHTS_0'];
    // Armour plate meshes have a steel shell plus a dark solidified rim, and the
    // merged Trim mesh can carry rivets/beads/steel; every other node keeps the
    // strict one-material/one-primitive contract from T23. T44's sword is one mesh
    // with three authored slots (blade steel, dark-steel guard, leather grip), so it
    // uses an allow-list exactly like armour.
    const armourNodes = new Set(recipe.components.armour?.nodes ?? []);
    const armourMaterials = new Set(recipe.componentMaterials?.armour ?? []);
    const swordNodes = new Set(recipe.components.sword?.nodes ?? []);
    const swordMaterials = new Set(recipe.componentMaterials?.sword ?? []);
    // T54 per-component texture caps: the exporter swaps in `@<cap>` material clones.
    const textureCaps = (recipe.export.componentTextureSizes ?? {}) as Record<string, number>;
    for (const mesh of meshRows) {
        const nodeName = mesh.nodeNames[0] ?? '';
        const isArmour = armourNodes.has(nodeName);
        const isSword = swordNodes.has(nodeName);
        assertComponent(mesh.skins.every((skin) => skin === 0), component, `${mesh.name}: not bound to skin 0`);
        assertComponent(mesh.primitives.length >= 1, component, `${mesh.name}: no primitives`);
        assertComponent(
            isArmour || isSword ? mesh.primitives.length <= 3 : mesh.primitives.length === 1,
            component,
            `${mesh.name}: unexpected primitive count ${mesh.primitives.length}`
        );
        const expectedMaterial = (recipe.nodeMaterials as Record<string, string>)[nodeName];
        if (!isArmour && !isSword) assertComponent(expectedMaterial !== undefined, component, `${mesh.name}: no recipe nodeMaterials entry`);
        // T54: a component whose textures are capped exports `PREFIX_Material@<cap>`
        // clones (same shader, downscaled maps), so the name check accepts exactly that
        // suffix and nothing else.
        const allowedSuffixes = [''];
        if (textureCaps[component] !== undefined) allowedSuffixes.push(`@${textureCaps[component]}`);
        const matchesDeclared = (actual: string, declared: string): boolean =>
            allowedSuffixes.some((suffix) => actual === `${declared}${suffix}`);
        const inSet = (actual: string, set: Set<string>): boolean => [...set].some((declared) => matchesDeclared(actual, declared));
        for (const primitive of mesh.primitives) {
            if (isArmour) {
                assertComponent(
                    primitive.material !== null && inSet(primitive.material, armourMaterials),
                    component,
                    `${mesh.name}: material ${primitive.material} is not an armour material`
                );
            } else if (isSword) {
                assertComponent(
                    primitive.material !== null && inSet(primitive.material, swordMaterials),
                    component,
                    `${mesh.name}: material ${primitive.material} is not a sword material`
                );
            } else {
                assertComponent(
                    primitive.material !== null && expectedMaterial !== undefined && matchesDeclared(primitive.material, expectedMaterial),
                    component,
                    `${mesh.name}: material ${primitive.material} != ${expectedMaterial}`
                );
            }
            assertComponent(primitive.vertexCount > 0, component, `${mesh.name}: zero vertices`);
            for (const attribute of allowedAttributes) assertComponent(primitive.attributes.includes(attribute), component, `${mesh.name}: missing ${attribute}`);
            assertComponent(!primitive.hasJoints1, component, `${mesh.name}: more than 4 influences (JOINTS_1 present)`);
            assertComponent(primitive.weightStats !== null, component, `${mesh.name}: no skin weights`);
            const stats = primitive.weightStats;
            const influenceLimit = Number(recipe.export.influenceCount);
            assertComponent(stats.maxInfluences <= influenceLimit, component, `${mesh.name}: ${stats.maxInfluences} influences`);
            assertComponent(stats.minInfluences >= 1, component, `${mesh.name}: unweighted vertices`);
            assertComponent(stats.badJoint === 0, component, `${mesh.name}: joint index out of range`);
            assertComponent(Math.abs(stats.maxSum - 1) <= 1e-3, component, `${mesh.name}: weight sum max ${stats.maxSum}`);
            assertComponent(Math.abs(stats.minSum - 1) <= 1e-3, component, `${mesh.name}: weight sum min ${stats.minSum}`);
            assertComponent(primitive.bounds !== null, component, `${mesh.name}: no POSITION min/max`);
        }
    }

    // Component-dependent extents. Only the combined file carries the complete
    // character; head/body/armour are intentionally partial.
    if (component === 'combined') {
        assertComponent(worldBounds.min[1] >= -0.001 && worldBounds.min[1] <= 0.001, component, `feet are not at y=0: ${worldBounds.min[1]}`);
        assertComponent(worldBounds.max[1] > recipe.character.bodyHeightM - 0.03, component, `combined actor is shorter than expected: ${worldBounds.max[1]}`);
        assertComponent(worldBounds.max[1] < recipe.character.maxTotalHeightM, component, `combined actor exceeds max height: ${worldBounds.max[1]}`);
    } else if (component === 'head') {
        assertComponent(worldBounds.min[1] > 0.8, component, `head component unexpectedly reaches the ground: ${worldBounds.min[1]}`);
        assertComponent(worldBounds.max[1] > recipe.character.bodyHeightM - 0.05, component, `head component is too short: ${worldBounds.max[1]}`);
    } else if (component === 'body') {
        assertComponent(worldBounds.min[1] >= -0.001 && worldBounds.min[1] <= 0.001, component, `body feet are not at y=0: ${worldBounds.min[1]}`);
        assertComponent(worldBounds.max[1] < recipe.split.neckCutZ + 0.05, component, `body component crosses the neck cut: ${worldBounds.max[1]}`);
    } else if (component === 'armour') {
        // Greaves stop above the boots' ankle and the gorget stops at the neck, so
        // armour must stay inside these anatomical bounds and never reach the floor.
        assertComponent(worldBounds.min[1] > 0.05, component, `armour reaches the floor: ${worldBounds.min[1]}`);
        // The gorget is authored to tuck under the neck split (+ground shift), so a
        // 10 mm allowance above the recipe cut is expected rather than a leak.
        assertComponent(worldBounds.max[1] < recipe.split.neckCutZ + 0.01, component, `armour crosses the neck cut: ${worldBounds.max[1]}`);
        // A variant may ship a restrained armour component (the ranger's leather
        // bracers) instead of a cuirass, so the torso reach is only required when the
        // recipe actually enables a torso piece.
        const pieces = (recipe.armour?.config as { pieces?: Record<string, boolean> } | undefined)?.pieces ?? {};
        const torsoPiece = Boolean(pieces.breastplate || pieces.backplate || pieces.gorget);
        assertComponent(
            torsoPiece ? worldBounds.max[1] > 1.2 : worldBounds.max[1] > 0.6,
            component,
            torsoPiece ? `armour is missing the torso: ${worldBounds.max[1]}` : `armour is empty: ${worldBounds.max[1]}`
        );
    } else if (component === 'sword') {
        // A held sword hangs at the right hand: it must never reach the floor, it must
        // stay below the neck, and its extents must be sword-sized (the prop is 0.78 m
        // blade + 0.19 m grip, so a < 1.1 m box is the honest upper bound).
        assertComponent(worldBounds.min[1] >= -0.001, component, `sword reaches the floor: ${worldBounds.min[1]}`);
        assertComponent(worldBounds.max[1] < recipe.split.neckCutZ, component, `sword crosses the neck cut: ${worldBounds.max[1]}`);
        assertComponent(worldBounds.max[0] - worldBounds.min[0] < 0.6, component, `sword is too wide: ${worldBounds.max[0] - worldBounds.min[0]}`);
        assertComponent(worldBounds.max[2] - worldBounds.min[2] < 0.6, component, `sword is too deep: ${worldBounds.max[2] - worldBounds.min[2]}`);
        assertComponent(worldBounds.max[1] - worldBounds.min[1] > 0.6, component, `sword is too short: ${worldBounds.max[1] - worldBounds.min[1]}`);
    }
    // The X-centre rule is a character rule. A one-handed held prop is deliberately
    // off-centre, so the combined actor (which now contains it) and the sword itself
    // are exempt; the head/body/armour still prove the character is centred.
    if (component !== 'sword' && !(component === 'combined' && recipe.components.sword !== undefined)) {
        assertComponent(Math.abs(worldBounds.min[0] + worldBounds.max[0]) < 0.02, component, 'character is not X-centred');
    }
    assertComponent(worldBounds.max[0] - worldBounds.min[0] < 1.4, component, 'width is not human-scale');

    assertComponent(report.embeddedTextureBytes <= (recipe.export.maxTextureBytes as number), component, `texture bytes ${report.embeddedTextureBytes} exceed budget`);
    for (const image of imageRows) {
        assertComponent(image.width > 0 && image.height > 0, component, `${image.name}: undecodable dimensions`);
        assertComponent(image.width <= (recipe.export.maxTextureSize as number) && image.height <= (recipe.export.maxTextureSize as number), component, `${image.name}: exceeds max texture size`);
    }

    for (const material of materialRows) {
        // T54: a capped component exports `<materialName>@<cap>` clones of the same
        // recipe material, so strip exactly that suffix before the definition lookup.
        const capSuffix = textureCaps[component] !== undefined ? `@${textureCaps[component]}` : null;
        const declaredName =
            capSuffix !== null && material.name !== null && material.name.endsWith(capSuffix)
                ? material.name.slice(0, -capSuffix.length)
                : material.name;
        const definition = Object.values(recipe.materials).find((candidate) => candidate.materialName === declaredName);
        assertComponent(definition !== undefined, component, `${material.name}: no recipe material definition`);
        assertComponent(material.baseColorTexture !== null, component, `${material.name}: no baseColorTexture`);
        assertComponent(material.alphaMode === definition.alphaMode, component, `${material.name}: alpha ${material.alphaMode} != ${definition.alphaMode}`);
        assertComponent(material.doubleSided, component, `${material.name}: not doubleSided`);
        if (definition.normalMap) assertComponent(material.normalTexture !== null, component, `${material.name}: missing normalTexture`);
        if (definition.ormMap) {
            assertComponent(material.occlusionTexture !== null, component, `${material.name}: missing occlusionTexture`);
            assertComponent(material.metallicRoughnessTexture !== null, component, `${material.name}: missing metallicRoughnessTexture`);
            assertComponent(
                material.occlusionTextureIndex === material.metallicRoughnessTextureIndex,
                component,
                `${material.name}: occlusion and metallicRoughness do not share one image`
            );
        }
    }

    return report;
}

/**
 * Verify that head + body + armour is exactly the combined actor: same mesh names,
 * same per-material primitives/attributes/bounds, identical inverse bind matrices
 * and additive totals. Because every file exports the same objects from one
 * source scene rather than a separately regenerated body, this is a strong
 * equality check, not a heuristic.
 */
export function validateComponentAssemblies(
    combined: GlbReport,
    head: GlbReport,
    body: GlbReport,
    recipe: Recipe,
    armour?: GlbReport,
    sword?: GlbReport
): void {
    const combinedMap = new Map(combined.meshes.map((mesh) => [mesh.nodeNames[0], mesh]));
    const headMap = new Map(head.meshes.map((mesh) => [mesh.nodeNames[0], mesh]));
    const bodyMap = new Map(body.meshes.map((mesh) => [mesh.nodeNames[0], mesh]));
    // Armour is optional in the T34 roster (the forest ranger ships leather bracers
    // as an armour component, but a variant without plate must still validate).
    const armourMap = new Map((armour?.meshes ?? []).map((mesh) => [mesh.nodeNames[0], mesh]));
    // T44: the held sword is an optional generated mesh component with the same
    // partition/union/IBM contract as the body parts.
    const swordMap = new Map((sword?.meshes ?? []).map((mesh) => [mesh.nodeNames[0], mesh]));
    const parts = [headMap, bodyMap, ...(armourMap.size > 0 ? [armourMap] : []), ...(swordMap.size > 0 ? [swordMap] : [])];
    const union = [...headMap.keys(), ...bodyMap.keys(), ...armourMap.keys(), ...swordMap.keys()];
    assert(union.length === combinedMap.size, `head+body+armour+sword mesh count ${union.length} != combined ${combinedMap.size}`);
    for (const name of union) {
        assert(combinedMap.has(name), `combined is missing component mesh ${name}`);
        const owners = parts.filter((part) => part.has(name)).length;
        assert(owners === 1, `mesh ${name} is in ${owners} components`);
    }
    // The armour file must not smuggle the body in, and the body must not carry plate.
    const armourNodes = new Set(recipe.components.armour?.nodes ?? []);
    for (const name of armourMap.keys()) assert(armourNodes.has(name), `armour file contains non-armour mesh ${name}`);
    for (const name of [...headMap.keys(), ...bodyMap.keys()]) assert(!armourNodes.has(name), `body/head file contains armour mesh ${name}`);
    const swordNodes = new Set(recipe.components.sword?.nodes ?? []);
    for (const name of swordMap.keys()) assert(swordNodes.has(name), `sword file contains non-sword mesh ${name}`);
    for (const name of [...headMap.keys(), ...bodyMap.keys(), ...armourMap.keys()]) assert(!swordNodes.has(name), `body/head/armour file contains sword mesh ${name}`);

    // T54: a component may ship downscaled textures (`<Material>@<cap>` clones), which is
    // a declared texture-size difference, not a geometry difference. The assembly proof
    // compares the DECLARED material name so geometry/skinning equality is still exact.
    const declaredMaterial = (name: string | null): string | null => (name === null ? null : name.replace(/@\d+$/, ''));
    const primitiveKey = (primitive: { material: string | null; vertexCount: number; triangles: number | null; attributes: string[]; bounds: { min: Vec3; max: Vec3 } | null }): string =>
        JSON.stringify({
            material: declaredMaterial(primitive.material),
            vertexCount: primitive.vertexCount,
            triangles: primitive.triangles,
            attributes: primitive.attributes,
            bounds: primitive.bounds
        });
    for (const [name, combinedMesh] of combinedMap) {
        const componentMesh = headMap.get(name) ?? bodyMap.get(name) ?? armourMap.get(name) ?? swordMap.get(name);
        assert(componentMesh !== undefined, `combined mesh ${name} is absent from every component`);
        const combinedKeys = combinedMesh.primitives.map(primitiveKey).sort();
        const componentKeys = componentMesh.primitives.map(primitiveKey).sort();
        assert(combinedKeys.length === componentKeys.length, `${name}: primitive count changed across files`);
        for (let index = 0; index < combinedKeys.length; index += 1) {
            assert(combinedKeys[index] === componentKeys[index], `${name}: primitive ${index} changed across files`);
        }
        assert(
            JSON.stringify(combinedMesh.skins) === JSON.stringify(componentMesh.skins),
            `${name}: skin binding changed across files`
        );
    }
    const componentReports = [head, body, ...(armour === undefined ? [] : [armour]), ...(sword === undefined ? [] : [sword])];
    const vertexTotal = componentReports.reduce((total, report) => total + report.totals.vertices, 0);
    const triangleTotal = componentReports.reduce((total, report) => total + report.totals.triangles, 0);
    assert(combined.totals.vertices === vertexTotal, `vertex totals do not add up: ${combined.totals.vertices} != ${vertexTotal}`);
    assert(combined.totals.triangles === triangleTotal, `triangle totals do not add up: ${combined.totals.triangles} != ${triangleTotal}`);
    for (const [label, report] of [
        ['head', head],
        ['body', body],
        ...(armour === undefined ? [] : [['armour', armour]]),
        ...(sword === undefined ? [] : [['sword', sword]])
    ] as Array<[string, GlbReport]>) {
        assert(combined.skins[0].ibmSha256 === report.skins[0].ibmSha256, `${label} inverse bind matrices differ from combined`);
        assert(
            JSON.stringify(combined.skins[0].jointNames) === JSON.stringify(report.skins[0].jointNames),
            `${label} joint order differs from combined`
        );
        assert(report.rootNodeIsIdentity, `${label} root node is not identity`);
        // Clip lists must match exactly across components: same names, order and
        // durations, which is what allows a synchronised animation group.
        assert(
            JSON.stringify(combined.animations.map((clip) => `${clip.name}:${clip.durationS}`)) ===
                JSON.stringify(report.animations.map((clip) => `${clip.name}:${clip.durationS}`)),
            `${label} clip list differs from combined`
        );
    }
}
