/**
 * GLB byte-level inspector and animation evaluator for the animal roster.
 *
 * The inspector trusts the shipped bytes, not the Blender scene: it parses the
 * GLB container, reads accessors, reconstructs the node hierarchy, samples every
 * animation clip, evaluates linear-blend skinning and reports geometry envelopes,
 * ground contact, loop seams and root drift. Rendering evidence is separate
 * (`scripts/render_glb.py`), so structural and visual checks cannot mask each
 * other.
 *
 * Coordinate space: all vectors/matrices are glTF space (Y up, metres, +Z
 * forward). No Blender axis conversion happens here.
 */

import { readFileSync } from 'node:fs';
import {
    composeTrs,
    cubicSpline,
    findInterval,
    invertMat4,
    mat4Identity,
    multiplyMat4,
    quatAngleDeg,
    quatIdentity,
    quatNormalize,
    quatSlerp,
    type Quat,
    type Vec3
} from './math';
import { assert, sha256Buffer } from './util';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
// Ground/loop thresholds live with the policy checks; the inspector reports raw
// numbers so a future roster can choose different budgets without re-parsing.

type GltfAccessor = {
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
    min?: number[];
    max?: number[];
    normalized?: boolean;
    sparse?: unknown;
};

type GltfBufferView = { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; name?: string };

type GltfImage = { name?: string; mimeType?: string; bufferView?: number; uri?: string };

type GltfTexture = { sampler?: number; source?: number; name?: string };

type GltfMaterial = {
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
    emissiveTexture?: { index: number };
    emissiveFactor?: number[];
    extensions?: Record<string, unknown>;
};

type GltfPrimitive = {
    attributes: Record<string, number>;
    indices?: number;
    material?: number;
    mode?: number;
    targets?: Array<Record<string, number>>;
};

type GltfMesh = { name?: string; primitives: GltfPrimitive[]; weights?: number[] };

type GltfSkin = { name?: string; joints: number[]; skeleton?: number; inverseBindMatrices?: number };

type GltfNode = {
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

type GltfAnimationSampler = { input: number; output: number; interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE' };

type GltfAnimation = {
    name?: string;
    channels: Array<{ sampler: number; target: { node?: number; path: 'translation' | 'rotation' | 'scale' | 'weights' } }>;
    samplers: GltfAnimationSampler[];
};

export type GltfDocument = {
    asset: { version: string; generator?: string; copyright?: string; extras?: Record<string, unknown> };
    scene?: number;
    scenes?: Array<{ name?: string; nodes?: number[] }>;
    nodes?: GltfNode[];
    meshes?: GltfMesh[];
    skins?: GltfSkin[];
    materials?: GltfMaterial[];
    textures?: GltfTexture[];
    images?: GltfImage[];
    samplers?: Array<Record<string, unknown>>;
    accessors?: GltfAccessor[];
    bufferViews?: GltfBufferView[];
    buffers?: Array<{ byteLength: number; uri?: string }>;
    cameras?: unknown[];
    animations?: GltfAnimation[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
};

export type ParsedGlb = {
    byteLength: number;
    json: GltfDocument;
    bin: Buffer;
    chunks: Array<{ type: number; length: number }>;
};

export type AccessorData = { count: number; components: number; values: Float64Array };

export type PrimitiveReport = {
    mesh: number;
    primitive: number;
    meshName: string | null;
    tris: number;
    vertices: number;
    attributes: string[];
    material: number | null;
    materialName: string | null;
    normalMapped: boolean;
    hasTangents: boolean;
    hasUvs: boolean;
    hasSkinAttributes: boolean;
};

export type ImageReport = { index: number; name: string | null; mimeType: string | null; width: number; height: number; bytes: number };

export type MaterialReport = {
    index: number;
    name: string | null;
    alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
    doubleSided: boolean;
    baseColorTexture: boolean;
    normalTexture: boolean;
    metallicRoughnessTexture: boolean;
    occlusionTexture: boolean;
    emissiveTexture: boolean;
    metallicFactor: number;
    roughnessFactor: number;
    extensions: string[];
};

export type ClipReport = {
    index: number;
    name: string;
    startS: number;
    endS: number;
    durationS: number;
    channels: number;
    samplers: number;
    rotationChannels: number;
    translationChannels: number;
    scaleChannels: number;
    targetNodes: number;
    sampledFrames: number;
    /** Max first-vs-last rotation angle over exported rotation channels. */
    loopSeamDeg: number;
    /** Max first-vs-last translation distance over exported translation channels. */
    loopSeamTranslationM: number;
    /** Skinned-geometry envelope over sampled frames. */
    bounds: { min: Vec3; max: Vec3 };
    /** Lowest skinned vertex Y across frames (ground contact evidence). */
    groundMinY: number;
    /** Highest per-frame minimum Y: 0 for a planted idle, >0 if airborne. */
    groundMaxFrameMinY: number;
    /** Per-sampled-frame lowest skinned vertex Y (same order as sampled times). */
    groundSamples: number[];
    /** Max horizontal movement (XZ) of the Root/Hips node world position. */
    rootWorldDriftM: number;
    /** Net horizontal displacement (last sample - first sample) of that node. */
    rootWorldNetDriftM: number;
    /** Node whose world position was tracked for drift. */
    driftNode: string | null;
};

export type WeightsReport = {
    vertices: number;
    maxInfluences: number;
    maxSumError: number;
    zeroWeightVertices: number;
    invalidJointRefs: number;
    hasSecondJointSet: boolean;
};

export type GlbReport = {
    path: string;
    bytes: number;
    sha256: string;
    asset: { version: string; generator: string | null; copyright: string | null };
    jsonBytes: number;
    binBytes: number;
    extensionsUsed: string[];
    extensionsRequired: string[];
    nodes: number;
    meshes: number;
    skins: Array<{ index: number; name: string | null; joints: number; jointNames: string[]; rootJoints: string[] }>;
    primitives: PrimitiveReport[];
    tris: number;
    materials: MaterialReport[];
    images: ImageReport[];
    textures: number;
    cameras: number;
    lights: boolean;
    sceneRoots: Array<{ index: number; name: string | null; identity: boolean; translation: Vec3; rotation: Quat; scale: Vec3 }>;
    weights: WeightsReport;
    clips: ClipReport[];
    /** Static bind-pose bounds (no animation). */
    bindBounds: { min: Vec3; max: Vec3 } | null;
};

export function parseGlbBuffer(buffer: Buffer, label = 'buffer'): ParsedGlb {
    assert(buffer.length >= 12, `${label}: too short for a GLB header`);
    const magic = buffer.readUInt32LE(0);
    const version = buffer.readUInt32LE(4);
    const declaredLength = buffer.readUInt32LE(8);
    assert(magic === GLB_MAGIC, `${label}: not a GLB (magic ${magic.toString(16)})`);
    assert(version === 2, `${label}: unsupported GLB version ${version}`);
    assert(declaredLength === buffer.length, `${label}: declared length ${declaredLength} != actual ${buffer.length}`);
    let offset = 12;
    let json: GltfDocument | null = null;
    let bin = Buffer.alloc(0);
    const chunks: Array<{ type: number; length: number }> = [];
    while (offset + 8 <= buffer.length) {
        const chunkLength = buffer.readUInt32LE(offset);
        const chunkType = buffer.readUInt32LE(offset + 4);
        const start = offset + 8;
        const end = start + chunkLength;
        assert(end <= buffer.length, `${label}: chunk overruns the file at ${offset}`);
        const chunk = buffer.subarray(start, end);
        if (chunkType === CHUNK_JSON) {
            assert(json === null, `${label}: duplicate JSON chunk`);
            json = JSON.parse(chunk.toString('utf8')) as GltfDocument;
        } else if (chunkType === CHUNK_BIN) {
            assert(bin.length === 0, `${label}: duplicate BIN chunk`);
            bin = Buffer.from(chunk);
        }
        chunks.push({ type: chunkType, length: chunkLength });
        offset = end + ((4 - (chunkLength % 4)) % 4);
    }
    assert(json !== null, `${label}: missing JSON chunk`);
    return { byteLength: buffer.length, json, bin, chunks };
}

export function parseGlb(path: string): ParsedGlb {
    return parseGlbBuffer(readFileSync(path), path);
}

/** Read one accessor into a normalized Float64Array (row-major, components per element). */
export function readAccessor(glb: ParsedGlb, index: number): AccessorData {
    const accessor = glb.json.accessors?.[index];
    assert(accessor !== undefined, `accessor ${index} missing`);
    assert(accessor.sparse === undefined, `accessor ${index}: sparse accessors are unsupported`);
    const components = TYPE_COMPONENTS[accessor.type];
    assert(components !== undefined, `accessor ${index}: unknown type ${accessor.type}`);
    const values = new Float64Array(accessor.count * components);
    if (accessor.bufferView === undefined) return { count: accessor.count, components, values };
    const view = glb.json.bufferViews?.[accessor.bufferView];
    assert(view !== undefined, `accessor ${index}: bufferView ${accessor.bufferView} missing`);
    const componentBytes = COMPONENT_BYTES[accessor.componentType];
    assert(componentBytes !== undefined, `accessor ${index}: componentType ${accessor.componentType} unsupported`);
    const elementBytes = componentBytes * components;
    const stride = view.byteStride ?? elementBytes;
    const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const { bin } = glb;
    assert(base + stride * (accessor.count - 1) + elementBytes <= bin.length || accessor.count === 0, `accessor ${index}: reads past the BIN chunk`);
    const read = (offset: number): number => {
        switch (accessor.componentType) {
            case 5120: return bin.readInt8(offset);
            case 5121: return bin.readUInt8(offset);
            case 5122: return bin.readInt16LE(offset);
            case 5123: return bin.readUInt16LE(offset);
            case 5125: return bin.readUInt32LE(offset);
            case 5126: return bin.readFloatLE(offset);
            default: throw new Error(`accessor ${index}: unsupported componentType`);
        }
    };
    const normalize = accessor.normalized === true;
    for (let element = 0; element < accessor.count; element += 1) {
        const elementBase = base + element * stride;
        for (let component = 0; component < components; component += 1) {
            let value = read(elementBase + component * componentBytes);
            if (normalize) {
                if (accessor.componentType === 5121) value /= 255;
                else if (accessor.componentType === 5123) value /= 65535;
                else if (accessor.componentType === 5120) value = Math.max(value / 127, -1);
                else if (accessor.componentType === 5122) value = Math.max(value / 32767, -1);
            }
            values[element * components + component] = value;
        }
    }
    return { count: accessor.count, components, values };
}

/** Minimum/maximum per component across an accessor (no reliance on min/max fields). */
export function accessorRange(glb: ParsedGlb, index: number): { min: Vec3; max: Vec3 } | null {
    const accessor = glb.json.accessors?.[index];
    if (accessor === undefined) return null;
    const data = readAccessor(glb, index);
    if (data.count === 0) return null;
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let element = 0; element < data.count; element += 1) {
        for (let component = 0; component < Math.min(3, data.components); component += 1) {
            const value = data.values[element * data.components + component];
            min[component] = Math.min(min[component], value);
            max[component] = Math.max(max[component], value);
        }
    }
    return { min, max };
}

/** PNG/JPEG dimensions from the embedded bytes; null when the format is unsupported. */
export function imageDimensions(bytes: Buffer): { width: number; height: number } | null {
    if (bytes.length > 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < bytes.length) {
            if (bytes[offset] !== 0xff) {
                offset += 1;
                continue;
            }
            const marker = bytes[offset + 1];
            if (marker === 0xd8 || marker === 0xd9) {
                offset += 2;
                continue;
            }
            const length = bytes.readUInt16BE(offset + 2);
            if (marker >= 0xc0 && marker <= 0xc3) {
                return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
            }
            offset += 2 + length;
        }
    }
    return null;
}

function identityOfNode(node: GltfNode): { identity: boolean; translation: Vec3; rotation: Quat; scale: Vec3 } {
    if (node.matrix !== undefined) {
        const m = node.matrix;
        const identity = m.every((value, index) => Math.abs(value - (index % 5 === 0 ? 1 : 0)) < 1e-6);
        return {
            identity,
            translation: [m[12] ?? 0, m[13] ?? 0, m[14] ?? 0],
            rotation: quatIdentity(),
            scale: [1, 1, 1]
        };
    }
    const translation: Vec3 = [node.translation?.[0] ?? 0, node.translation?.[1] ?? 0, node.translation?.[2] ?? 0];
    const rotation: Quat = [node.rotation?.[0] ?? 0, node.rotation?.[1] ?? 0, node.rotation?.[2] ?? 0, node.rotation?.[3] ?? 1];
    const scale: Vec3 = [node.scale?.[0] ?? 1, node.scale?.[1] ?? 1, node.scale?.[2] ?? 1];
    const identity = translation.every((value) => Math.abs(value) < 1e-6)
        && Math.abs(rotation[0]) < 1e-6 && Math.abs(rotation[1]) < 1e-6 && Math.abs(rotation[2]) < 1e-6 && Math.abs(1 - Math.abs(rotation[3])) < 1e-6
        && scale.every((value) => Math.abs(value - 1) < 1e-6);
    return { identity, translation, rotation, scale };
}

type LocalTransform = { translation: Vec3; rotation: Quat; scale: Vec3 };

function localTransformOfNode(node: GltfNode): LocalTransform {
    if (node.matrix !== undefined) return decomposeMatrix(node.matrix);
    return {
        translation: [node.translation?.[0] ?? 0, node.translation?.[1] ?? 0, node.translation?.[2] ?? 0],
        rotation: [node.rotation?.[0] ?? 0, node.rotation?.[1] ?? 0, node.rotation?.[2] ?? 0, node.rotation?.[3] ?? 1],
        scale: [node.scale?.[0] ?? 1, node.scale?.[1] ?? 1, node.scale?.[2] ?? 1]
    };
}

/** Decompose an affine 4x4 into translation/quaternion/scale. */
export function decomposeMatrix(matrix: number[] | Float64Array): LocalTransform {
    const m = matrix;
    const translation: Vec3 = [m[12], m[13], m[14]];
    const sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    const scale: Vec3 = [sx || 1, sy || 1, sz || 1];
    const r00 = m[0] / scale[0], r01 = m[4] / scale[1], r02 = m[8] / scale[2];
    const r10 = m[1] / scale[0], r11 = m[5] / scale[1], r12 = m[9] / scale[2];
    const r20 = m[2] / scale[0], r21 = m[6] / scale[1], r22 = m[10] / scale[2];
    const trace = r00 + r11 + r22;
    let rotation: Quat;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        rotation = [(r21 - r12) / s, (r02 - r20) / s, (r10 - r01) / s, 0.25 * s];
    } else if (r00 > r11 && r00 > r22) {
        const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
        rotation = [0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s];
    } else if (r11 > r22) {
        const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
        rotation = [(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s];
    } else {
        const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
        rotation = [(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s];
    }
    return { translation, rotation: quatNormalize(rotation), scale };
}

type SceneGraph = {
    parentOf: Int32Array;
    roots: number[];
    order: number[];
};

function sceneGraphOf(gltf: GltfDocument): SceneGraph {
    const nodes = gltf.nodes ?? [];
    const parentOf = new Int32Array(nodes.length).fill(-1);
    nodes.forEach((node, index) => {
        (node.children ?? []).forEach((child) => {
            parentOf[child] = index;
        });
    });
    const scene = gltf.scenes?.[gltf.scene ?? 0];
    const roots = scene?.nodes !== undefined ? [...scene.nodes] : nodes.map((_, index) => index).filter((index) => parentOf[index] === -1);
    const order: number[] = [];
    const visit = (index: number, depth: number): void => {
        assert(depth < 256, `node hierarchy too deep at ${index}`);
        order.push(index);
        (nodes[index].children ?? []).forEach((child) => visit(child, depth + 1));
    };
    roots.forEach((root) => visit(root, 0));
    return { parentOf, roots, order };
}

/** World matrix per node, parents before children. */
function worldMatrices(gltf: GltfDocument, locals: LocalTransform[], graph: SceneGraph): Float64Array[] {
    const worlds: Float64Array[] = (gltf.nodes ?? []).map(() => mat4Identity());
    graph.order.forEach((index) => {
        const local = composeTrs(locals[index].translation, locals[index].rotation, locals[index].scale);
        const parent = graph.parentOf[index];
        worlds[index] = parent === -1 ? local : multiplyMat4(worlds[parent], local);
    });
    return worlds;
}

type SampledTrack = {
    times: Float64Array;
    values: Float64Array;
    components: number;
    interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
    path: 'translation' | 'rotation' | 'scale' | 'weights';
};

/** Evaluate an animation track at an absolute time (seconds). */
export function evaluateTrack(track: SampledTrack, time: number): number[] {
    const { times, values, components, interpolation } = track;
    const keyCount = times.length;
    if (keyCount === 0) return new Array(components).fill(0);
    if (interpolation === 'STEP') {
        let index = 0;
        for (let key = 0; key < keyCount; key += 1) if (times[key] <= time) index = key;
        return Array.from(values.subarray(index * components, (index + 1) * components));
    }
    if (interpolation === 'CUBICSPLINE') {
        // Layout per key: inTangent, value, outTangent.
        const stride = components * 3;
        const interval = findInterval(times, time);
        const index = Math.min(interval.index, keyCount - 2);
        const next = index + 1;
        const delta = times[next] - times[index];
        const t = delta === 0 ? 0 : (time - times[index]) / delta;
        const out: number[] = new Array(components);
        for (let component = 0; component < components; component += 1) {
            const outTangent = values[index * stride + components + component];
            const value0 = values[index * stride + components * 2 + component];
            const inTangent = values[next * stride + component];
            const value1 = values[next * stride + components * 2 + component];
            out[component] = cubicSpline(value0, outTangent, value1, inTangent, t, delta);
        }
        return out;
    }
    const interval = findInterval(times, time);
    const index = interval.index;
    const next = Math.min(index + 1, keyCount - 1);
    if (next === index || interval.fraction === 0) {
        return Array.from(values.subarray(index * components, (index + 1) * components));
    }
    if (track.path === 'rotation') {
        const a: Quat = [values[index * 4], values[index * 4 + 1], values[index * 4 + 2], values[index * 4 + 3]];
        const b: Quat = [values[next * 4], values[next * 4 + 1], values[next * 4 + 2], values[next * 4 + 3]];
        return [...quatSlerp(a, b, interval.fraction)];
    }
    const out: number[] = new Array(components);
    for (let component = 0; component < components; component += 1) {
        out[component] = values[index * components + component] + (values[next * components + component] - values[index * components + component]) * interval.fraction;
    }
    return out;
}

function tracksOfAnimation(glb: ParsedGlb, animation: GltfAnimation): Map<string, SampledTrack> {
    const tracks = new Map<string, SampledTrack>();
    animation.channels.forEach((channel) => {
        if (channel.target.node === undefined) return;
        if (channel.target.path === 'weights') return;
        const sampler = animation.samplers[channel.sampler];
        const input = readAccessor(glb, sampler.input);
        const output = readAccessor(glb, sampler.output);
        const track: SampledTrack = {
            times: input.values,
            values: output.values,
            components: channel.target.path === 'rotation' ? 4 : 3,
            interpolation: sampler.interpolation ?? 'LINEAR',
            path: channel.target.path
        };
        tracks.set(`${channel.target.node}:${channel.target.path}`, track);
    });
    return tracks;
}

function firstLastValue(track: SampledTrack): { first: number[]; last: number[] } {
    const { values, components, times, interpolation } = track;
    if (interpolation === 'CUBICSPLINE') {
        const stride = components * 3;
        const last = times.length - 1;
        return {
            first: Array.from(values.subarray(components, components * 2)),
            last: Array.from(values.subarray(last * stride + components, last * stride + components * 2))
        };
    }
    const last = times.length - 1;
    return {
        first: Array.from(values.subarray(0, components)),
        last: Array.from(values.subarray(last * components, last * components + components))
    };
}

type SkinContext = {
    joints: number[];
    inverseBind: Float64Array[];
    meshNode: number;
    primitives: Array<{ mesh: number; primitive: number; positions: Vec3[]; joints: Float64Array; weights: Float64Array; components: number; vertexCount: number }>;
};

function skinContextsOf(glb: ParsedGlb): SkinContext[] {
    const gltf = glb.json;
    const contexts: SkinContext[] = [];
    (gltf.skins ?? []).forEach((skin, skinIndex) => {
        const meshNodes = (gltf.nodes ?? []).map((node, index) => ({ node, index })).filter(({ node }) => node.skin === skinIndex && node.mesh !== undefined);
        // glTF allows one skin to be shared by several mesh nodes. The roster only
        // has one; multiple users would need per-node joint matrices, so refuse
        // rather than silently reporting wrong bounds.
        assert(meshNodes.length <= 1, `skin ${skinIndex}: shared by multiple mesh nodes is unsupported`);
        if (meshNodes.length === 0) return;
        const meshNode = meshNodes[0].index;
        const mesh = gltf.meshes?.[meshNodes[0].node.mesh ?? -1];
        if (mesh === undefined) return;
        const inverseBind: Float64Array[] = [];
        if (skin.inverseBindMatrices !== undefined) {
            const data = readAccessor(glb, skin.inverseBindMatrices);
            for (let joint = 0; joint < skin.joints.length; joint += 1) {
                const matrix = new Float64Array(16);
                for (let element = 0; element < 16; element += 1) matrix[element] = data.values[joint * 16 + element];
                inverseBind.push(matrix);
            }
        } else {
            skin.joints.forEach(() => inverseBind.push(mat4Identity()));
        }
        const primitives = mesh.primitives.map((primitive, primitiveIndex) => {
            const positionData = readAccessor(glb, primitive.attributes.POSITION);
            const positions: Vec3[] = [];
            for (let vertex = 0; vertex < positionData.count; vertex += 1) {
                positions.push([positionData.values[vertex * 3], positionData.values[vertex * 3 + 1], positionData.values[vertex * 3 + 2]]);
            }
            const jointData = primitive.attributes.JOINTS_0 !== undefined ? readAccessor(glb, primitive.attributes.JOINTS_0) : null;
            const weightData = primitive.attributes.WEIGHTS_0 !== undefined ? readAccessor(glb, primitive.attributes.WEIGHTS_0) : null;
            return {
                mesh: meshNodes[0].node.mesh ?? -1,
                primitive: primitiveIndex,
                positions,
                joints: jointData?.values ?? new Float64Array(positionData.count * 4),
                weights: weightData?.values ?? new Float64Array(positionData.count * 4),
                components: jointData?.components ?? 4,
                vertexCount: positionData.count
            };
        });
        contexts.push({ joints: skin.joints, inverseBind, meshNode, primitives });
    });
    return contexts;
}

type FrameSkinning = {
    joints: Float64Array[];
    min: Vec3;
    max: Vec3;
};

function skinnedFrame(glb: ParsedGlb, context: SkinContext, worlds: Float64Array[], meshWorldInverse: Float64Array): FrameSkinning {
    const jointMatrices = context.joints.map((jointNode, jointIndex) => {
        const world = worlds[jointNode];
        return multiplyMat4(multiplyMat4(meshWorldInverse, world), context.inverseBind[jointIndex]);
    });
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    context.primitives.forEach((primitive) => {
        for (let vertex = 0; vertex < primitive.vertexCount; vertex += 1) {
            const px = primitive.positions[vertex][0];
            const py = primitive.positions[vertex][1];
            const pz = primitive.positions[vertex][2];
            let sx = 0;
            let sy = 0;
            let sz = 0;
            let weightSum = 0;
            for (let influence = 0; influence < primitive.components; influence += 1) {
                const weight = primitive.weights[vertex * primitive.components + influence];
                if (weight === 0) continue;
                const joint = primitive.joints[vertex * primitive.components + influence];
                const matrix = jointMatrices[joint];
                sx += (matrix[0] * px + matrix[4] * py + matrix[8] * pz + matrix[12]) * weight;
                sy += (matrix[1] * px + matrix[5] * py + matrix[9] * pz + matrix[13]) * weight;
                sz += (matrix[2] * px + matrix[6] * py + matrix[10] * pz + matrix[14]) * weight;
                weightSum += weight;
            }
            // A zero-weight vertex is reported by the policy layer; here it is
            // pinned to the bind-pose position so bounds stay finite.
            if (weightSum === 0) {
                sx = px;
                sy = py;
                sz = pz;
            } else if (Math.abs(weightSum - 1) > 1e-4) {
                sx /= weightSum;
                sy /= weightSum;
                sz /= weightSum;
            }
            min[0] = Math.min(min[0], sx);
            min[1] = Math.min(min[1], sy);
            min[2] = Math.min(min[2], sz);
            max[0] = Math.max(max[0], sx);
            max[1] = Math.max(max[1], sy);
            max[2] = Math.max(max[2], sz);
        }
    });
    return { joints: jointMatrices, min, max };
}

function clamp(value: number, low: number, high: number): number {
    return Math.max(low, Math.min(high, value));
}

/** Load, validate the container and fully inspect one GLB. */
export function inspectGlb(path: string, options: { sampleAnimation?: boolean } = {}): GlbReport {
    const glb = parseGlb(path);
    const gltf = glb.json;
    const graph = sceneGraphOf(gltf);
    const baseLocals = (gltf.nodes ?? []).map((node) => localTransformOfNode(node));
    const baseWorlds = worldMatrices(gltf, baseLocals, graph);
    const baseNodes = gltf.nodes ?? [];
    const scene = gltf.scenes?.[gltf.scene ?? 0];
    const sceneRoots = (scene?.nodes ?? graph.roots).map((index) => {
        const identity = identityOfNode(baseNodes[index] ?? {});
        return { index, name: baseNodes[index]?.name ?? null, identity: identity.identity, translation: identity.translation, rotation: identity.rotation, scale: identity.scale };
    });

    const primitiveReports: PrimitiveReport[] = [];
    let tris = 0;
    (gltf.meshes ?? []).forEach((mesh, meshIndex) => {
        mesh.primitives.forEach((primitive, primitiveIndex) => {
            const mode = primitive.mode ?? 4;
            const positionCount = primitive.attributes.POSITION !== undefined ? readAccessor(glb, primitive.attributes.POSITION).count : 0;
            const indexCount = primitive.indices !== undefined ? readAccessor(glb, primitive.indices).count : 0;
            const primitiveTris = mode === 4 ? (primitive.indices !== undefined ? indexCount : positionCount) / 3 : 0;
            tris += primitiveTris;
            const material = primitive.material !== undefined ? gltf.materials?.[primitive.material] : undefined;
            const attributes = Object.keys(primitive.attributes).sort();
            primitiveReports.push({
                mesh: meshIndex,
                primitive: primitiveIndex,
                meshName: mesh.name ?? null,
                tris: primitiveTris,
                vertices: positionCount,
                attributes,
                material: primitive.material ?? null,
                materialName: material?.name ?? null,
                normalMapped: material?.normalTexture !== undefined,
                hasTangents: primitive.attributes.TANGENT !== undefined,
                hasUvs: primitive.attributes.TEXCOORD_0 !== undefined,
                hasSkinAttributes: primitive.attributes.JOINTS_0 !== undefined && primitive.attributes.WEIGHTS_0 !== undefined
            });
        });
    });

    const images: ImageReport[] = (gltf.images ?? []).map((image, index) => {
        const view = image.bufferView !== undefined ? gltf.bufferViews?.[image.bufferView] : undefined;
        const bytes = view !== undefined ? glb.bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength) : Buffer.alloc(0);
        const dimensions = imageDimensions(bytes);
        return {
            index,
            name: image.name ?? null,
            mimeType: image.mimeType ?? null,
            width: dimensions?.width ?? 0,
            height: dimensions?.height ?? 0,
            bytes: bytes.length
        };
    });

    const materials: MaterialReport[] = (gltf.materials ?? []).map((material, index) => {
        const pbr = material.pbrMetallicRoughness ?? {};
        return {
            index,
            name: material.name ?? null,
            alphaMode: material.alphaMode ?? 'OPAQUE',
            doubleSided: material.doubleSided === true,
            baseColorTexture: pbr.baseColorTexture !== undefined,
            normalTexture: material.normalTexture !== undefined,
            metallicRoughnessTexture: pbr.metallicRoughnessTexture !== undefined,
            occlusionTexture: material.occlusionTexture !== undefined,
            emissiveTexture: material.emissiveTexture !== undefined,
            metallicFactor: pbr.metallicFactor ?? 1,
            roughnessFactor: pbr.roughnessFactor ?? 1,
            extensions: Object.keys(material.extensions ?? {}).sort()
        };
    });

    // Weight audit over every skinned primitive: sums, influence count, joint refs.
    const weights: WeightsReport = { vertices: 0, maxInfluences: 0, maxSumError: 0, zeroWeightVertices: 0, invalidJointRefs: 0, hasSecondJointSet: false };
    const skinCounts = (gltf.skins ?? []).map((skin) => skin.joints.length);
    (gltf.meshes ?? []).forEach((mesh) => {
        mesh.primitives.forEach((primitive) => {
            if (primitive.attributes.JOINTS_0 === undefined || primitive.attributes.WEIGHTS_0 === undefined) return;
            if (primitive.attributes.JOINTS_1 !== undefined) weights.hasSecondJointSet = true;
            const joints = readAccessor(glb, primitive.attributes.JOINTS_0);
            const weightData = readAccessor(glb, primitive.attributes.WEIGHTS_0);
            const jointLimit = Math.max(...(skinCounts.length > 0 ? skinCounts : [0]));
            weights.vertices += joints.count;
            for (let vertex = 0; vertex < joints.count; vertex += 1) {
                let sum = 0;
                let influences = 0;
                for (let component = 0; component < weightData.components; component += 1) {
                    const weight = weightData.values[vertex * weightData.components + component];
                    const joint = joints.values[vertex * joints.components + component];
                    if (weight > 0) influences += 1;
                    if (joint < 0 || joint >= jointLimit) weights.invalidJointRefs += 1;
                    sum += weight;
                }
                weights.maxInfluences = Math.max(weights.maxInfluences, influences);
                weights.maxSumError = Math.max(weights.maxSumError, Math.abs(sum - 1));
                if (sum === 0) weights.zeroWeightVertices += 1;
            }
        });
    });

    const skinContexts = skinContextsOf(glb);
    // Bind-pose bounds: node defaults with skinning applied (identity when the
    // inverse bind matrices match the rest pose, but an exporter may bake a rest
    // offset, so evaluate instead of assuming).
    const bindMin: Vec3 = [Infinity, Infinity, Infinity];
    const bindMax: Vec3 = [-Infinity, -Infinity, -Infinity];
    let bindMeasured = false;
    skinContexts.forEach((context) => {
        const meshWorldInverse = invertMat4(baseWorlds[context.meshNode]);
        const frame = skinnedFrame(glb, context, baseWorlds, meshWorldInverse);
        for (let axis = 0; axis < 3; axis += 1) {
            bindMin[axis] = Math.min(bindMin[axis], frame.min[axis]);
            bindMax[axis] = Math.max(bindMax[axis], frame.max[axis]);
        }
        bindMeasured = true;
    });

    const clips: ClipReport[] = [];
    if (options.sampleAnimation !== false) {
        (gltf.animations ?? []).forEach((animation, animationIndex) => {
            const tracks = tracksOfAnimation(glb, animation);
            let startS = Infinity;
            let endS = -Infinity;
            let loopSeamDeg = 0;
            let loopSeamTranslationM = 0;
            const rotationChannels: SampledTrack[] = [];
            const translationChannels: SampledTrack[] = [];
            tracks.forEach((track) => {
                if (track.times.length === 0) return;
                startS = Math.min(startS, track.times[0]);
                endS = Math.max(endS, track.times[track.times.length - 1]);
                if (track.path === 'rotation') rotationChannels.push(track);
                if (track.path === 'translation') translationChannels.push(track);
            });
            if (!Number.isFinite(startS)) {
                startS = 0;
                endS = 0;
            }
            rotationChannels.forEach((track) => {
                const { first, last } = firstLastValue(track);
                loopSeamDeg = Math.max(loopSeamDeg, quatAngleDeg(first as Quat, last as Quat));
            });
            translationChannels.forEach((track) => {
                const { first, last } = firstLastValue(track);
                const distance = Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]);
                loopSeamTranslationM = Math.max(loopSeamTranslationM, distance);
            });
            const durationS = Math.max(0, endS - startS);
            const sampleCount = options.sampleAnimation === false ? 0 : clamp(Math.round(durationS * 16) + 1, 3, 65);
            const clipMin: Vec3 = [Infinity, Infinity, Infinity];
            const clipMax: Vec3 = [-Infinity, -Infinity, -Infinity];
            let groundMinY = Infinity;
            let groundMaxFrameMinY = -Infinity;
            const groundSamples: number[] = [];
            let rootWorldDriftM = 0;
            let rootWorldNetDriftM = 0;
            let driftNode: string | null = null;
            let driftLast: Vec3 | null = null;
            const driftTarget = (gltf.nodes ?? []).findIndex((node) => /^(hips|hip|root)$/i.test(node.name ?? ''));
            let driftOrigin: Vec3 | null = null;
            // Drift is measured per clip from its own first sampled frame: a loop
            // must return the root to the same world spot, while a one-shot clip
            // may legitimately end elsewhere (the policy layer decides).
            for (let sample = 0; sample < sampleCount; sample += 1) {
                const time = sampleCount === 1 ? startS : startS + (durationS * sample) / (sampleCount - 1);
                const locals = baseLocals.map((local) => ({ ...local }));
                tracks.forEach((track, key) => {
                    const node = Number(key.split(':')[0]);
                    const value = evaluateTrack(track, time);
                    if (track.path === 'translation') locals[node].translation = [value[0], value[1], value[2]];
                    else if (track.path === 'rotation') locals[node].rotation = quatNormalize([value[0], value[1], value[2], value[3]]);
                    else if (track.path === 'scale') locals[node].scale = [value[0], value[1], value[2]];
                });
                const worlds = worldMatrices(gltf, locals, graph);
                // Skinned bounds for this frame.
                let frameMinY = Infinity;
                skinContexts.forEach((context) => {
                    const meshWorldInverse = invertMat4(worlds[context.meshNode]);
                    const frame = skinnedFrame(glb, context, worlds, meshWorldInverse);
                    for (let axis = 0; axis < 3; axis += 1) {
                        clipMin[axis] = Math.min(clipMin[axis], frame.min[axis]);
                        clipMax[axis] = Math.max(clipMax[axis], frame.max[axis]);
                    }
                    frameMinY = Math.min(frameMinY, frame.min[1]);
                });
                if (Number.isFinite(frameMinY)) {
                    groundMinY = Math.min(groundMinY, frameMinY);
                    groundMaxFrameMinY = Math.max(groundMaxFrameMinY, frameMinY);
                    groundSamples.push(Number(frameMinY.toFixed(5)));
                }
                if (driftTarget >= 0) {
                    const world = worlds[driftTarget];
                    const position: Vec3 = [world[12], world[13], world[14]];
                    if (driftOrigin === null) driftOrigin = position;
                    else {
                        const horizontal = Math.hypot(position[0] - driftOrigin[0], position[2] - driftOrigin[2]);
                        if (horizontal > rootWorldDriftM) {
                            rootWorldDriftM = horizontal;
                            driftNode = (gltf.nodes ?? [])[driftTarget]?.name ?? null;
                        }
                    }
                    driftLast = position;
                }
            }
            if (!Number.isFinite(groundMinY)) groundMinY = 0;
            if (!Number.isFinite(groundMaxFrameMinY)) groundMaxFrameMinY = 0;
            if (!Number.isFinite(clipMin[0])) {
                clipMin[0] = 0; clipMin[1] = 0; clipMin[2] = 0;
                clipMax[0] = 0; clipMax[1] = 0; clipMax[2] = 0;
            }
            clips.push({
                index: animationIndex,
                name: animation.name ?? `Animation_${animationIndex}`,
                startS,
                endS,
                durationS,
                channels: animation.channels.length,
                samplers: animation.samplers.length,
                rotationChannels: rotationChannels.length,
                translationChannels: translationChannels.length,
                scaleChannels: tracks.size - rotationChannels.length - translationChannels.length,
                targetNodes: new Set(animation.channels.map((channel) => channel.target.node)).size,
                sampledFrames: sampleCount,
                loopSeamDeg,
                loopSeamTranslationM,
                bounds: { min: clipMin, max: clipMax },
                groundMinY,
                groundMaxFrameMinY,
                groundSamples,
                rootWorldDriftM,
                rootWorldNetDriftM: driftOrigin !== null && driftLast !== null ? Math.hypot(driftLast[0] - driftOrigin[0], driftLast[2] - driftOrigin[2]) : 0,
                driftNode: driftNode ?? (driftTarget >= 0 ? (gltf.nodes ?? [])[driftTarget]?.name ?? null : null)
            });
        });
    }

    const report: GlbReport = {
        path,
        bytes: glb.byteLength,
        sha256: sha256Buffer(readFileSync(path)),
        asset: {
            version: gltf.asset?.version ?? 'unknown',
            generator: gltf.asset?.generator ?? null,
            copyright: gltf.asset?.copyright ?? null
        },
        jsonBytes: glb.chunks.find((chunk) => chunk.type === CHUNK_JSON)?.length ?? 0,
        binBytes: glb.chunks.find((chunk) => chunk.type === CHUNK_BIN)?.length ?? 0,
        extensionsUsed: [...(gltf.extensionsUsed ?? [])].sort(),
        extensionsRequired: [...(gltf.extensionsRequired ?? [])].sort(),
        nodes: (gltf.nodes ?? []).length,
        meshes: (gltf.meshes ?? []).length,
        skins: (gltf.skins ?? []).map((skin, index) => ({
            index,
            name: skin.name ?? null,
            joints: skin.joints.length,
            jointNames: skin.joints.map((joint) => gltf.nodes?.[joint]?.name ?? `node_${joint}`),
            rootJoints: skin.joints.filter((joint) => graph.parentOf[joint] === -1 || !skin.joints.includes(graph.parentOf[joint])).map((joint) => gltf.nodes?.[joint]?.name ?? `node_${joint}`)
        })),
        primitives: primitiveReports,
        tris,
        materials,
        images,
        textures: (gltf.textures ?? []).length,
        cameras: (gltf.cameras ?? []).length,
        lights: (gltf.extensionsUsed ?? []).includes('KHR_lights_punctual'),
        sceneRoots,
        weights,
        clips,
        bindBounds: bindMeasured ? { min: bindMin, max: bindMax } : null
    };
    return report;
}
