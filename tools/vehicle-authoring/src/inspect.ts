// GLB inspection: structural validation + metrics + animation envelopes.
//
// This runs independently of the exporter that produced the file (Blender's glTF
// exporter). The point is to verify the shipped GLB from the binary, not to trust the
// authoring session: triangle counts are derived from index accessor lengths, bounds are
// recomputed from POSITION data, and the animation envelope is reconstructed by sampling
// the animation channels against the node hierarchy.
//
// Validation results are machine-readable (`checks[]` with stable ids) so the pipeline
// report can gate on them without string matching.

import { AccessorReader } from './accessor';
import type { GlbDocument, GltfJson, GltfNode } from './gltf';
import { nodeParents, nodeTraversalOrder, resolveBuffer } from './gltf';
import type { Box3, Matrix4, Quaternion, Vector3 } from './math';
import {
    boxCenter,
    boxEmpty,
    boxExpand,
    boxIsValid,
    boxMerge,
    boxSize,
    matrixFromNodeTransform,
    matrixFromTrs,
    matrixMultiply,
    matrixTransformPoint,
    roundVector,
} from './math';

/** Severity of a validation finding. */
export type CheckSeverity = 'error' | 'warn' | 'info';

/** One validation finding with a stable id for gating. */
export type ValidationCheck = {
    id: string;
    severity: CheckSeverity;
    message: string;
    detail?: Record<string, unknown>;
};

/** Per-primitive metrics derived from the binary payload. */
export type PrimitiveMetrics = {
    meshIndex: number;
    primitiveIndex: number;
    meshName: string;
    mode: number;
    triangles: number;
    vertices: number;
    indexed: boolean;
    material: number | null;
    materialName: string | null;
    attributes: string[];
    uvChannels: number;
    hasTangents: boolean;
    hasNormals: boolean;
    localized: boolean;
    boundsLocal: Box3 | null;
};

/** Texture/image metrics used for the VRAM estimate. */
export type ImageMetrics = {
    index: number;
    name: string | null;
    mimeType: string;
    width: number;
    height: number;
    bytes: number;
    /** Uncompressed RGBA8 with a full mip chain (×4/3), the worst-case GPU residency. */
    vramBytes: number;
    usedAsBaseColor: boolean;
    usedAsNormal: boolean;
};

/** Animation clip summary with sampling-derived duration, affected nodes and measured motion. */
export type AnimationMetrics = {
    index: number;
    name: string;
    channels: number;
    targetNodes: number[];
    targetPaths: string[];
    duration: number;
    /** Bounds of all animated meshes across the whole clip, in root space. */
    envelope: Box3 | null;
    /**
     * Signed total angle swept by the first rotation channel, in degrees, measured by sampling the
     * clip. This is what catches "the metadata says 360° but the exported clip is not" — a claim about
     * intent is replaced by a measurement of the file.
     */
    sweptDegrees: number;
    /**
     * Peak-to-peak of the cumulative sweep, i.e. how far the joint actually travels. A symmetric
     * steering sweep has a net rotation of 0° but a range of 40°, so both numbers are needed.
     */
    sweepRangeDegrees: number;
    /**
     * Key-accurate sweep: the same unwrap applied to the clip's own keys instead of 33 resamples.
     * The 33-sample figure can lose a step where the quaternion crosses the ±180° hemisphere; this one
     * is what the metadata quotes (T51: turret yaw = exactly 360.00° over 193 keys).
     */
    sweptKeyDegrees: number;
    /** Sample times used for the sweep/height measurements (fractions of the duration). */
    sampleCount: number;
    /** Scene max-Y at the first sample, at its peak, and at the last sample (metres). */
    maxYStart: number;
    maxYPeak: number;
    maxYEnd: number;
    /**
     * T51 — "does this clip carry its children?". The first rotation channel's target node is the
     * joint; every mesh node in that node's subtree is a carried mesh. A turret+gun asset whose gun is
     * a child of the yaw node reports the gun here; if the gun were a sibling leaf in the assembly it
     * would not exist in this GLB at all, which is exactly the T47 blocker.
     */
    rotationTargetNode: number | null;
    /** Names of the mesh nodes inside the rotation target's subtree (carried geometry). */
    carriedMeshNames: string[];
    /** Max horizontal distance (m) of a carried mesh node ORIGIN from the joint origin, rest pose. */
    carriedOrbitRadius: number;
    /**
     * Net unwrapped azimuth (degrees) swept by the union centroid of the carried mesh VERTICES over
     * the 33 samples. This is a geometry measurement, not a hierarchy claim: a sibling gun would show
     * ~0°, a carried gun ~360°.
     */
    carriedOrbitDegrees: number;
    /** Per-sample horizontal radius of that centroid: a rigid orbit keeps min ≈ max. */
    carriedOrbitRadiusMin: number;
    carriedOrbitRadiusMax: number;
    /** Max-Y of the carried subtree (not the whole scene) at the first/peak/last sample. */
    subtreeMaxYStart: number;
    subtreeMaxYPeak: number;
    subtreeMaxYEnd: number;
    /**
     * Signed X-angle of the first rotation channel (2·atan2(q.x, q.w), degrees) at the sample with
     * the highest and lowest carried-subtree max-Y. This is the sign-convention measurement: for a
     * +Z-forward barrel, elevation is the NEGATIVE rotation about +X.
     */
    rotationXAtSubtreePeak: number;
    rotationXAtSubtreeMin: number;
};

/** Full inspection result for one GLB. */
export type Inspection = {
    file: string;
    bytes: number;
    /**
     * sha256 of the file bytes, filled by the caller that owns them (stage 03). The verifier recomputes
     * it from disk and compares: this is the T36 "hash matches the descriptor" check re-expressed for a
     * schema that has no hash field, so a file swapped between stages cannot pass silently.
     */
    sha256: string | null;
    container: 'glb' | 'gltf-json';
    containerNotes: string[];
    generator: string | null;
    extensionsUsed: string[];
    extensionsRequired: string[];
    nodeCount: number;
    meshCount: number;
    primitiveCount: number;
    triangleCount: number;
    vertexCount: number;
    materialCount: number;
    textureCount: number;
    imageCount: number;
    skinCount: number;
    animationCount: number;
    animations: AnimationMetrics[];
    images: ImageMetrics[];
    primitives: PrimitiveMetrics[];
    textureBytes: number;
    vramBytes: number;
    bounds: Box3 | null;
    /** Root-scene bounds including every animation envelope (the union). */
    boundsWithAnimation: Box3 | null;
    heightY: number;
    /** Indices of the default scene's root nodes (clips must not animate them). */
    rootNodes: number[];
    nodeNames: string[];
    checks: ValidationCheck[];
    /** True when no `error`-severity check fired. */
    ok: boolean;
};

/** glTF primitive mode 4 = TRIANGLES. */
const MODE_TRIANGLES = 4;

/** Parse PNG/JPEG dimensions from raw bytes (no decoder: header fields only). */
export function imageInfo(bytes: Uint8Array): { mimeType: string; width: number; height: number } {
    // PNG: 8-byte signature, then IHDR with width/height as big-endian uint32 at 16/20.
    if (bytes.byteLength > 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return { mimeType: 'image/png', width: view.getUint32(16, false), height: view.getUint32(20, false) };
    }
    // JPEG: scan for a SOF marker (0xFFC0..0xFFCF except C4/C8/CC), then height/width.
    if (bytes.byteLength > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < bytes.byteLength) {
            if (bytes[offset] !== 0xff) {
                offset++;
                continue;
            }
            const marker = bytes[offset + 1];
            const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
            const isStartOfFrame =
                marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
            if (isStartOfFrame) {
                const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
                const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
                return { mimeType: 'image/jpeg', width, height };
            }
            offset += 2 + segmentLength;
        }
    }
    return { mimeType: 'unknown', width: 0, height: 0 };
}

/** Collect texture indices referenced by a material, tagged by semantic. */
function materialTextureUsage(material: Record<string, unknown> | undefined): {
    baseColor: number[];
    normal: number[];
    all: number[];
} {
    const baseColor: number[] = [];
    const normal: number[] = [];
    const all: number[] = [];
    if (!material) return { baseColor, normal, all };
    const pbr = material.pbrMetallicRoughness as Record<string, { index?: number }> | undefined;
    const push = (target: number[], info: { index?: number } | undefined): void => {
        if (info && typeof info.index === 'number') {
            target.push(info.index);
            all.push(info.index);
        }
    };
    push(baseColor, pbr?.baseColorTexture);
    push(baseColor, material.emissiveTexture as { index?: number } | undefined);
    push(baseColor, material.occlusionTexture as { index?: number } | undefined);
    push(baseColor, pbr?.metallicRoughnessTexture);
    push(normal, material.normalTexture as { index?: number } | undefined);
    return { baseColor, normal, all };
}

/** Compute a mesh primitive's local bounds by transforming its POSITION accessor. */
function primitiveBounds(reader: AccessorReader, positions: number): Box3 {
    const values = reader.read(positions);
    const box = boxEmpty();
    for (let index = 0; index < values.length; index += 3) {
        boxExpand(box, [values[index], values[index + 1], values[index + 2]]);
    }
    return box;
}

/**
 * Sample a channel's value at time `t`.
 *
 * LINEAR for rotations is nlerp (glTF requires spherical linear interpolation for
 * LINEAR rotations; for envelope computation the difference is bounded by the keyframe
 * spacing and only widens the box by a few centimetres on a 0.3 m wheel — acceptable for
 * an envelope that is then padded). STEP holds the previous key.
 */
function sampleChannel(
    times: Float64Array,
    values: Float64Array,
    components: number,
    interpolation: string,
    t: number,
): number[] {
    const count = times.length;
    const valueAt = (keyIndex: number): number[] => {
        const out: number[] = [];
        for (let component = 0; component < components; component++) {
            out.push(values[keyIndex * components + component]);
        }
        return out;
    };
    if (count === 0) return new Array<number>(components).fill(0);
    if (t <= times[0]) return valueAt(0);
    if (t >= times[count - 1]) return valueAt(count - 1);

    for (let key = 0; key < count - 1; key++) {
        if (t >= times[key] && t <= times[key + 1]) {
            if (interpolation === 'STEP') return valueAt(key);
            const span = times[key + 1] - times[key];
            const alpha = span > 0 ? (t - times[key]) / span : 0;
            const a = valueAt(key);
            const b = valueAt(key + 1);
            if (components === 4) {
                // Quaternion: normalised lerp, sign-corrected for shortest path.
                const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
                const sign = dot < 0 ? -1 : 1;
                const mixed = a.map((value, index) => value * (1 - alpha) + b[index] * sign * alpha);
                const length =
                    Math.hypot(mixed[0], mixed[1], mixed[2], mixed[3]) || 1;
                return mixed.map((value) => value / length);
            }
            return a.map((value, index) => value * (1 - alpha) + b[index] * alpha);
        }
    }
    return valueAt(count - 1);
}

/** Collect every animation target as `nodeIndex → path → sampler` for fast sampling. */
function animationTargets(
    json: GltfJson,
    reader: AccessorReader,
    animationIndex: number,
): Map<number, Map<string, { times: Float64Array; values: Float64Array; components: number; interpolation: string }>> {
    const animation = json.animations?.[animationIndex];
    const out = new Map<number, Map<string, { times: Float64Array; values: Float64Array; components: number; interpolation: string }>>();
    if (!animation) return out;
    for (const channel of animation.channels) {
        if (channel.target.node === undefined) continue;
        const sampler = animation.samplers[channel.sampler];
        if (!sampler) continue;
        const times = reader.read(sampler.input);
        const values = reader.read(sampler.output);
        const components = reader.components(sampler.output);
        const perNode = out.get(channel.target.node) ?? new Map();
        perNode.set(channel.target.path, {
            times,
            values,
            components,
            interpolation: sampler.interpolation ?? 'LINEAR',
        });
        out.set(channel.target.node, perNode);
    }
    return out;
}

/** Compute world matrices for every node at a given clip time. */
function worldMatricesAtTime(
    json: GltfJson,
    targets: Map<number, Map<string, { times: Float64Array; values: Float64Array; components: number; interpolation: string }>>,
    t: number | null,
): Map<number, Matrix4> {
    const parents = nodeParents(json);
    const order = nodeTraversalOrder(json);
    const local = new Map<number, Matrix4>();

    for (const nodeIndex of order) {
        const node = json.nodes![nodeIndex];
        const base = matrixFromNodeTransform(node);
        if (t === null) {
            local.set(nodeIndex, base);
            continue;
        }
        const animated = targets.get(nodeIndex);
        if (!animated) {
            local.set(nodeIndex, base);
            continue;
        }
        // Rebuild TRS with animated components; untouched components keep their base value.
        const translation = (node.translation as Vector3 | undefined) ?? [0, 0, 0];
        const rotation = (node.rotation as Quaternion | undefined) ?? [0, 0, 0, 1];
        const scale = (node.scale as Vector3 | undefined) ?? [1, 1, 1];
        const translationChannel = animated.get('translation');
        const rotationChannel = animated.get('rotation');
        const scaleChannel = animated.get('scale');
        const animatedTranslation = translationChannel
            ? sampleChannel(
                  translationChannel.times,
                  translationChannel.values,
                  3,
                  translationChannel.interpolation,
                  t,
              ) as Vector3
            : translation;
        const animatedRotation = rotationChannel
            ? sampleChannel(rotationChannel.times, rotationChannel.values, 4, rotationChannel.interpolation, t) as Quaternion
            : rotation;
        const animatedScale = scaleChannel
            ? sampleChannel(scaleChannel.times, scaleChannel.values, 3, scaleChannel.interpolation, t) as Vector3
            : scale;
        local.set(
            nodeIndex,
            matrixFromTrs(animatedTranslation, animatedRotation, animatedScale),
        );
    }

    // Accumulate world matrices top-down.
    const world = new Map<number, Matrix4>();
    for (const nodeIndex of order) {
        const parent = parents[nodeIndex];
        const localMatrix = local.get(nodeIndex) ?? matrixFromTrs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
        world.set(
            nodeIndex,
            parent >= 0 ? matrixMultiply(world.get(parent) ?? matrixFromTrs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), localMatrix) : localMatrix,
        );
    }
    return world;
}

/**
 * Accumulate root-space bounds from ACTUAL vertex positions.
 *
 * Corner-transforming each mesh's AABB is only valid for translations: rotating a box inflates it (a
 * 0.623 m wheel at 45 deg reports a 0.881 m span), which pushed the car's animation envelope 13 cm below
 * the ground plane and overstated the tank's elevated muzzle by 28 cm. Animation envelopes therefore
 * sample vertices; the rest pose keeps the accessor AABB, which validation already proves exact.
 */
function sceneBoundsVertices(
    json: GltfJson,
    reader: AccessorReader,
    vertexCache: Map<number, Float64Array>,
    world: Map<number, Matrix4>,
    nodeFilter?: Set<number>,
): Box3 {
    const box = boxEmpty();
    for (const [nodeIndex, matrix] of world) {
        if (nodeFilter && !nodeFilter.has(nodeIndex)) continue;
        const node = json.nodes?.[nodeIndex];
        if (!node || node.mesh === undefined) continue;
        let vertices = vertexCache.get(node.mesh);
        if (!vertices) {
            const mesh = json.meshes?.[node.mesh];
            if (!mesh) continue;
            const chunks: Float64Array[] = [];
            let total = 0;
            for (const primitive of mesh.primitives) {
                if (primitive.attributes.POSITION === undefined) continue;
                const positions = reader.read(primitive.attributes.POSITION);
                chunks.push(positions);
                total += positions.length;
            }
            vertices = new Float64Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                vertices.set(chunk, offset);
                offset += chunk.length;
            }
            vertexCache.set(node.mesh, vertices);
        }
        for (let index = 0; index < vertices.length; index += 3) {
            boxExpand(box, matrixTransformPoint(matrix, [vertices[index], vertices[index + 1], vertices[index + 2]]));
        }
    }
    return box;
}

/** Every node index inside `root`'s subtree (inclusive), following `children` links. */
function nodeSubtree(json: GltfJson, root: number): Set<number> {
    const out = new Set<number>();
    const stack = [root];
    while (stack.length > 0) {
        const index = stack.pop()!;
        if (out.has(index)) continue;
        out.add(index);
        for (const child of json.nodes?.[index]?.children ?? []) stack.push(child);
    }
    return out;
}

/** Mesh nodes inside `root`'s subtree — the geometry a joint carries when it rotates. */
function subtreeMeshNodes(json: GltfJson, root: number): Set<number> {
    const out = new Set<number>();
    for (const index of nodeSubtree(json, root)) {
        if (json.nodes?.[index]?.mesh !== undefined) out.add(index);
    }
    return out;
}

/**
 * Centroid of the transformed vertices of `nodeFilter` under `world`.
 *
 * T51 uses this as the geometric proof that a joint carries its children: a rigidly carried subtree
 * orbits the joint, so the centroid's azimuth sweeps while its radius stays constant. A hierarchy
 * claim alone would not prove it — the centroid is computed from POSITION data.
 */
function vertexCentroid(
    json: GltfJson,
    reader: AccessorReader,
    vertexCache: Map<number, Float64Array>,
    world: Map<number, Matrix4>,
    nodeFilter: Set<number>,
): Vector3 | null {
    let x = 0;
    let y = 0;
    let z = 0;
    let count = 0;
    for (const nodeIndex of nodeFilter) {
        const node = json.nodes?.[nodeIndex];
        if (!node || node.mesh === undefined) continue;
        let vertices = vertexCache.get(node.mesh);
        if (!vertices) {
            const mesh = json.meshes?.[node.mesh];
            if (!mesh) continue;
            const chunks: Float64Array[] = [];
            let total = 0;
            for (const primitive of mesh.primitives) {
                if (primitive.attributes.POSITION === undefined) continue;
                const positions = reader.read(primitive.attributes.POSITION);
                chunks.push(positions);
                total += positions.length;
            }
            vertices = new Float64Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                vertices.set(chunk, offset);
                offset += chunk.length;
            }
            vertexCache.set(node.mesh, vertices);
        }
        const matrix = world.get(nodeIndex);
        if (!matrix) continue;
        for (let index = 0; index < vertices.length; index += 3) {
            const point = matrixTransformPoint(matrix, [vertices[index], vertices[index + 1], vertices[index + 2]]);
            x += point[0];
            y += point[1];
            z += point[2];
            count += 1;
        }
    }
    if (count === 0) return null;
    return [x / count, y / count, z / count];
}

/** Accumulate the root-space bounds of every mesh node using the supplied world matrices. */
function sceneBoundsFor(
    json: GltfJson,
    reader: AccessorReader,
    meshBounds: Map<number, Box3>,
    world: Map<number, Matrix4>,
): Box3 {
    const box = boxEmpty();
    for (const [nodeIndex, matrix] of world) {
        const node = json.nodes?.[nodeIndex];
        if (!node || node.mesh === undefined) continue;
        const localBox = meshBounds.get(node.mesh);
        if (!localBox || !boxIsValid(localBox)) continue;
        // Transform all 8 corners of the local AABB (conservative under rotation).
        for (let corner = 0; corner < 8; corner++) {
            const point: Vector3 = [
                corner & 1 ? localBox.max[0] : localBox.min[0],
                corner & 2 ? localBox.max[1] : localBox.min[1],
                corner & 4 ? localBox.max[2] : localBox.min[2],
            ];
            boxExpand(box, matrixTransformPoint(matrix, point));
        }
    }
    return box;
}

/**
 * Signed single-axis angle of a quaternion about `axis` (0=x, 1=y, 2=z), in degrees.
 *
 * For a rotation that keeps one axis fixed, `2·atan2(component, w)` unwraps past 180° on its own for
 * a positive component; the component is sign-normalised once per clip so a 360° sweep reports
 * 0 → 360 instead of 0 → 180 → −180 → 0.
 */
function singleAxisAngle(quaternion: Quaternion, axis: 0 | 1 | 2, direction: number): number {
    const component = quaternion[axis] * direction;
    return (2 * Math.atan2(component, quaternion[3]) * 180) / Math.PI;
}

/** Pick the axis a clip rotates about, plus the component sign that keeps the sweep positive. */
function dominantRotationAxis(channel: { values: Float64Array } | null): { axis: 0 | 1 | 2; direction: number } | null {
    if (!channel) return null;
    const totals = [0, 0, 0];
    for (let key = 0; key < channel.values.length; key += 4) {
        for (let component = 0; component < 3; component++) {
            totals[component] += Math.abs(channel.values[key + component]);
        }
    }
    let axis: 0 | 1 | 2 = 0;
    if (totals[1] > totals[axis]) axis = 1;
    if (totals[2] > totals[axis]) axis = 2;
    if (totals[axis] < 1e-9) return null;
    // Direction from the key with the largest |component| on that axis (sin(θ/2) > 0 for 0<θ<360).
    let best = 0;
    let bestValue = 0;
    for (let key = 0; key < channel.values.length; key += 4) {
        if (Math.abs(channel.values[key + axis]) > Math.abs(bestValue)) {
            bestValue = channel.values[key + axis];
            best = key;
        }
    }
    return { axis, direction: bestValue < 0 ? -1 : 1 };
}

/**
 * Inspect a parsed GLB document.
 *
 * `file` is only used for reporting. Every check id is stable so callers can assert on
 * specific failures.
 */
export function inspectDocument(document: GlbDocument, file: string, bytes: number): Inspection {
    const { json, bin } = document;
    const reader = new AccessorReader(json, bin);
    const checks: ValidationCheck[] = [];
    const error = (id: string, message: string, detail?: Record<string, unknown>): void => {
        checks.push({ id, severity: 'error', message, ...(detail ? { detail } : {}) });
    };
    const warn = (id: string, message: string, detail?: Record<string, unknown>): void => {
        checks.push({ id, severity: 'warn', message, ...(detail ? { detail } : {}) });
    };
    const info = (id: string, message: string, detail?: Record<string, unknown>): void => {
        checks.push({ id, severity: 'info', message, ...(detail ? { detail } : {}) });
    };

    // --- container -----------------------------------------------------------
    for (const note of document.notes) {
        warn('container.note', note);
    }

    // --- cameras / lights / helpers -----------------------------------------
    if ((json.cameras?.length ?? 0) > 0) {
        error('content.cameras', `document contains ${json.cameras!.length} camera(s)`);
    }
    if ((json.nodes ?? []).some((node) => node.camera !== undefined)) {
        error('content.cameraNodes', 'a node references a camera');
    }
    const lightExtension = 'KHR_lights_punctual';
    if ((json.extensionsUsed ?? []).includes(lightExtension)) {
        error('content.lights', `document uses ${lightExtension}`);
    }
    // Cosmetic helper prefixes Blender's exporter can emit for empties.
    const helperNodes = (json.nodes ?? [])
        .map((node, index) => ({ name: node.name ?? '', index }))
        .filter(({ name }) => /^(empty|helper|grid|floor|plane\.helper|axis)/i.test(name));
    if (helperNodes.length > 0) {
        warn('content.helperNodes', `${helperNodes.length} node(s) look like authoring helpers`, {
            nodes: helperNodes.slice(0, 8),
        });
    }

    // --- node graph integrity -------------------------------------------------
    const nodes = json.nodes ?? [];
    const parents = nodeParents(json);
    if (parents.length > 0) {
        parents.forEach((parent, index) => {
            if (parent < 0) return;
            // Multiple parents are impossible in glTF; detect duplicate child entries.
            const parentNode = nodes[parent];
            const occurrences = (parentNode.children ?? []).filter((child) => child === index).length;
            if (occurrences > 1) {
                error('graph.duplicateChild', `node ${index} appears ${occurrences} times in node ${parent}.children`);
            }
        });
    }
    const traversal = nodeTraversalOrder(json);
    if (traversal.length !== nodes.length) {
        warn('graph.unreachedNodes', `${nodes.length - traversal.length} node(s) are not reachable from the default scene`);
    }
    const sceneRoots = new Set(json.scenes?.[json.scene ?? 0]?.nodes ?? []);
    if (sceneRoots.size === 0) {
        warn('graph.emptyScene', 'default scene has no root nodes');
    }

    // --- accessors / buffer views --------------------------------------------
    const binLength = (json.buffers?.[0] ? resolveBuffer(document, 0) : bin)?.byteLength ?? 0;
    (json.bufferViews ?? []).forEach((view, index) => {
        const start = view.byteOffset ?? 0;
        if (start + view.byteLength > binLength) {
            error('accessor.bufferViewOverrun', `bufferViews[${index}] exceeds the buffer (${start}+${view.byteLength} > ${binLength})`);
        }
        if (start % 4 !== 0) {
            warn('accessor.bufferViewAlignment', `bufferViews[${index}].byteOffset ${start} is not 4-byte aligned`);
        }
    });
    (json.accessors ?? []).forEach((accessor, index) => {
        if (accessor.bufferView !== undefined) {
            const componentSize = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[accessor.componentType];
            if (!componentSize) {
                error('accessor.componentType', `accessors[${index}] has unknown componentType ${accessor.componentType}`);
            } else {
                const offset = (json.bufferViews?.[accessor.bufferView]?.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
                if (offset % componentSize !== 0) {
                    error('accessor.misaligned', `accessors[${index}] byteOffset ${offset} is not a multiple of ${componentSize}`);
                }
            }
        }
    });

    // --- primitives ----------------------------------------------------------
    const primitives: PrimitiveMetrics[] = [];
    const meshBounds = new Map<number, Box3>();
    let triangleCount = 0;
    let vertexCount = 0;

    (json.meshes ?? []).forEach((mesh, meshIndex) => {
        const unionBox = boxEmpty();
        mesh.primitives.forEach((primitive, primitiveIndex) => {
            const mode = primitive.mode ?? MODE_TRIANGLES;
            const positions = primitive.attributes.POSITION;
            if (positions === undefined) {
                error('primitive.position', `meshes[${meshIndex}].primitives[${primitiveIndex}] has no POSITION`);
                return;
            }
            let vertices = 0;
            let triangles = 0;
            try {
                vertices = reader.count(positions);
                if (primitive.indices !== undefined) {
                    const indexCount = reader.count(primitive.indices);
                    if (mode === MODE_TRIANGLES && indexCount % 3 !== 0) {
                        error(
                            'primitive.indexCount',
                            `meshes[${meshIndex}].primitives[${primitiveIndex}] index count ${indexCount} is not divisible by 3`,
                        );
                    }
                    triangles = mode === MODE_TRIANGLES ? indexCount / 3 : 0;
                } else {
                    triangles = mode === MODE_TRIANGLES ? vertices / 3 : 0;
                }
            } catch (cause) {
                error('primitive.accessor', `meshes[${meshIndex}].primitives[${primitiveIndex}] accessor error: ${(cause as Error).message}`);
                return;
            }

            // Verify POSITION min/max against the real data (spec requires them).
            const declared = json.accessors?.[positions];
            if (!declared?.min || !declared?.max) {
                error('primitive.positionBounds', `accessors[${positions}] (POSITION) is missing min/max`);
            } else {
                const computed = primitiveBounds(reader, positions);
                const tolerance = 1e-4;
                const drift = Math.max(
                    ...computed.min.map((value, axis) => Math.abs(value - declared.min![axis])),
                    ...computed.max.map((value, axis) => Math.abs(value - declared.max![axis])),
                );
                if (drift > tolerance) {
                    error('primitive.positionBoundsDrift', `accessors[${positions}] min/max drift ${drift.toFixed(6)} > ${tolerance}`, {
                        declaredMin: declared.min,
                        declaredMax: declared.max,
                        computedMin: roundVector(computed.min),
                        computedMax: roundVector(computed.max),
                    });
                }
            }

            // Normals must be unit length for correct shading.
            if (primitive.attributes.NORMAL !== undefined) {
                const normals = reader.read(primitive.attributes.NORMAL);
                let worst = 0;
                for (let index = 0; index < normals.length; index += 3) {
                    const length = Math.hypot(normals[index], normals[index + 1], normals[index + 2]);
                    worst = Math.max(worst, Math.abs(length - 1));
                }
                if (worst > 2e-3) {
                    warn('primitive.normalLength', `meshes[${meshIndex}].primitives[${primitiveIndex}] normal length deviation ${worst.toFixed(4)}`);
                }
            }

            // Tangents: required when the material samples a normal map (§3.7.2.1 recommends
            // generating them; our runtime uses normal maps so presence is mandatory here).
            const material = primitive.material !== undefined ? json.materials?.[primitive.material] : undefined;
            const usage = materialTextureUsage(material as Record<string, unknown> | undefined);
            const hasNormalMap = usage.normal.length > 0;
            const hasTangents = primitive.attributes.TANGENT !== undefined;
            if (hasNormalMap && !hasTangents) {
                error(
                    'primitive.missingTangents',
                    `meshes[${meshIndex}].primitives[${primitiveIndex}] samples a normal map but has no TANGENT attribute`,
                );
            }
            if (hasTangents) {
                const tangents = reader.read(primitive.attributes.TANGENT);
                let badW = 0;
                for (let index = 3; index < tangents.length; index += 4) {
                    if (Math.abs(Math.abs(tangents[index]) - 1) > 1e-3) badW++;
                }
                if (badW > 0) {
                    warn('primitive.tangentW', `${badW} tangent w components are not ±1 in meshes[${meshIndex}]`);
                }
            }

            // UV0 is required whenever any texture is sampled.
            const uvChannels = ['TEXCOORD_0', 'TEXCOORD_1', 'TEXCOORD_2'].filter(
                (name) => primitive.attributes[name] !== undefined,
            ).length;
            const textureCount = usage.all.length;
            if (textureCount > 0 && uvChannels === 0) {
                error(
                    'primitive.missingUV',
                    `meshes[${meshIndex}].primitives[${primitiveIndex}] is textured but has no TEXCOORD_0`,
                );
            }

            const localBox = primitiveBounds(reader, positions);
            boxMerge(unionBox, localBox);

            triangleCount += triangles;
            vertexCount += vertices;
            primitives.push({
                meshIndex,
                primitiveIndex,
                meshName: mesh.name ?? `mesh_${meshIndex}`,
                mode,
                triangles,
                vertices,
                indexed: primitive.indices !== undefined,
                material: primitive.material ?? null,
                materialName: (material?.name as string | undefined) ?? null,
                attributes: Object.keys(primitive.attributes).sort(),
                uvChannels,
                hasTangents,
                hasNormals: primitive.attributes.NORMAL !== undefined,
                localized: primitive.attributes.JOINTS_0 !== undefined,
                boundsLocal: boxIsValid(localBox) ? localBox : null,
            });
        });
        meshBounds.set(meshIndex, unionBox);
    });

    if (triangleCount === 0) {
        error('mesh.noTriangles', 'document contains no triangles');
    }

    // --- materials -----------------------------------------------------------
    (json.materials ?? []).forEach((material, index) => {
        if (!material.pbrMetallicRoughness) {
            warn('material.noPbr', `materials[${index}] (${material.name ?? 'unnamed'}) has no pbrMetallicRoughness block`);
        }
        const roughness = material.pbrMetallicRoughness?.roughnessFactor;
        const metallic = material.pbrMetallicRoughness?.metallicFactor;
        if (roughness !== undefined && (roughness < 0 || roughness > 1)) {
            error('material.roughnessRange', `materials[${index}].roughnessFactor ${roughness} outside [0,1]`);
        }
        if (metallic !== undefined && (metallic < 0 || metallic > 1)) {
            error('material.metallicRange', `materials[${index}].metallicFactor ${metallic} outside [0,1]`);
        }
        const usage = materialTextureUsage(material as Record<string, unknown>);
        for (const textureIndex of usage.all) {
            if (!json.textures?.[textureIndex]) {
                error('material.textureIndex', `materials[${index}] references missing textures[${textureIndex}]`);
            }
        }
    });

    // --- images / textures ---------------------------------------------------
    const baseColorTextures = new Set<number>();
    const normalTextures = new Set<number>();
    for (const material of json.materials ?? []) {
        const usage = materialTextureUsage(material as Record<string, unknown>);
        for (const textureIndex of usage.baseColor) baseColorTextures.add(textureIndex);
        for (const textureIndex of usage.normal) normalTextures.add(textureIndex);
    }

    // Vertex cache shared by every animation envelope in this document.
    const vertexCache = new Map<number, Float64Array>();

    const images: ImageMetrics[] = [];
    let textureBytes = 0;
    let vramBytes = 0;
    (json.images ?? []).forEach((image, index) => {
        let bytes: Uint8Array | null = null;
        if (image.bufferView !== undefined) {
            const view = json.bufferViews?.[image.bufferView];
            if (view) {
                const buffer = resolveBuffer(document, view.buffer);
                bytes = buffer.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
            }
        } else if (image.uri?.startsWith('data:')) {
            bytes = null; // data URIs are not produced by our exporter; treated as unknown size
        }
        if (!bytes) {
            warn('image.noPayload', `images[${index}] (${image.name ?? 'unnamed'}) has no inlined bufferView payload`);
            return;
        }
        const meta = imageInfo(bytes);
        if (meta.mimeType === 'unknown') {
            error('image.format', `images[${index}] (${image.name ?? 'unnamed'}) is neither PNG nor JPEG`);
        }
        if (meta.width > 2048 || meta.height > 2048) {
            error('image.oversize', `images[${index}] (${image.name ?? 'unnamed'}) is ${meta.width}x${meta.height}, exceeds the 2048 limit`);
        }
        if (image.mimeType && image.mimeType !== meta.mimeType) {
            warn('image.mimeMismatch', `images[${index}] declares ${image.mimeType} but header says ${meta.mimeType}`);
        }
        // Determine which material semantics reference this image (via textures).
        const textureIndices = (json.textures ?? [])
            .map((texture, textureIndex) => ({ texture, textureIndex }))
            .filter(({ texture }) => texture.source === index)
            .map(({ textureIndex }) => textureIndex);
        const usedAsBaseColor = textureIndices.some((textureIndex) => baseColorTextures.has(textureIndex));
        const usedAsNormal = textureIndices.some((textureIndex) => normalTextures.has(textureIndex));
        const uncompressed = meta.width * meta.height * 4;
        const withMips = Math.round(uncompressed * (4 / 3));
        textureBytes += bytes.byteLength;
        vramBytes += withMips;
        images.push({
            index,
            name: image.name ?? null,
            mimeType: meta.mimeType,
            width: meta.width,
            height: meta.height,
            bytes: bytes.byteLength,
            vramBytes: withMips,
            usedAsBaseColor,
            usedAsNormal,
        });
    });
    if (images.some((image) => image.width === 0)) {
        error('image.zeroSize', 'at least one image has zero dimensions');
    }

    // --- skins -----------------------------------------------------------------
    (json.skins ?? []).forEach((skin, index) => {
        skin.joints.forEach((joint, jointIndex) => {
            if (!nodes[joint]) error('skin.jointIndex', `skins[${index}].joints[${jointIndex}] references missing node ${joint}`);
        });
        if (skin.inverseBindMatrices !== undefined) {
            const count = reader.count(skin.inverseBindMatrices);
            if (count !== skin.joints.length) {
                error(
                    'skin.inverseBindCount',
                    `skins[${index}] inverseBindMatrices count ${count} != joints ${skin.joints.length}`,
                );
            }
        }
    });

    // --- animations ------------------------------------------------------------
    const animations: AnimationMetrics[] = [];
    (json.animations ?? []).forEach((animation, animationIndex) => {
        if (!animation.name) {
            warn('animation.unnamed', `animations[${animationIndex}] has no name`);
        }
        const targetNodes = new Set<number>();
        const targetPaths = new Set<string>();
        let duration = 0;
        animation.channels.forEach((channel, channelIndex) => {
            const sampler = animation.samplers[channel.sampler];
            if (!sampler) {
                error('animation.samplerIndex', `animations[${animationIndex}].channels[${channelIndex}] references missing sampler`);
                return;
            }
            if (channel.target.node !== undefined) targetNodes.add(channel.target.node);
            else warn('animation.noTarget', `animations[${animationIndex}].channels[${channelIndex}] has no target node`);
            targetPaths.add(channel.target.path);
            if (sampler.interpolation === 'CUBICSPLINE') {
                warn('animation.cubicspline', `animations[${animationIndex}] uses CUBICSPLINE; runtime samplers must support it`);
            }
            try {
                const times = reader.read(sampler.input);
                if (times.length > 0) duration = Math.max(duration, times[times.length - 1]);
                // Accessor type expectations: rotations need VEC4, translation/scale VEC3.
                const outputComponents = reader.components(sampler.output);
                const expected =
                    channel.target.path === 'rotation' ? 4 : channel.target.path === 'weights' ? 1 : 3;
                if (channel.target.path !== 'weights' && outputComponents !== expected) {
                    error(
                        'animation.outputType',
                        `animations[${animationIndex}] path ${channel.target.path} output has ${outputComponents} components (expected ${expected})`,
                    );
                }
                if (reader.count(sampler.input) !== reader.count(sampler.output)) {
                    error(
                        'animation.keyCount',
                        `animations[${animationIndex}] sampler input count ${reader.count(sampler.input)} != output count ${reader.count(sampler.output)}`,
                    );
                }
            } catch (cause) {
                error('animation.accessor', `animations[${animationIndex}] accessor error: ${(cause as Error).message}`);
            }
        });

        // Root nodes must stay unanimated so the runtime can drive the component root.
        for (const root of sceneRoots) {
            if (targetNodes.has(root)) {
                error('animation.animatesRoot', `animations[${animationIndex}] targets scene root node ${root} (${nodes[root]?.name ?? ''})`);
            }
        }

        // Animation envelope: sample every key time and union the transformed mesh bounds.
        const targets = animationTargets(json, reader, animationIndex);
        const sampleTimes = new Set<number>([0]);
        for (const perNode of targets.values()) {
            for (const channel of perNode.values()) {
                for (const time of channel.times) sampleTimes.add(time);
            }
        }
        const envelope = boxEmpty();
        for (const time of [...sampleTimes].sort((a, b) => a - b)) {
            boxMerge(
                envelope,
                sceneBoundsVertices(json, reader, vertexCache, worldMatricesAtTime(json, targets, time)),
            );
        }

        // Measure what the clip actually does at 33 evenly spaced samples.
        const sampleCount = 33;
        const sweepTimes: number[] = [];
        for (let sample = 0; sample < sampleCount; sample++) {
            sweepTimes.push((duration * sample) / (sampleCount - 1));
        }
        let sweptDegrees = 0;
        let sweepMinimum = 0;
        let sweepMaximum = 0;
        let previousSampleAngle: number | null = null;
        let maxYStart = 0;
        let maxYPeak = -Infinity;
        let maxYEnd = 0;

        // T51 carried-subtree measurement. The first rotation channel's target is the joint; every
        // mesh below it is carried geometry. Rest-pose world matrices give the orbit axis and the
        // carried node origins, so the radius is measured once and the azimuth sweep per sample.
        const rotationTargetEntry = [...targets.entries()].find(([, perNode]) => perNode.has('rotation')) ?? null;
        const rotationTargetNode = rotationTargetEntry ? rotationTargetEntry[0] : null;
        const rotationAxis = dominantRotationAxis(rotationTargetEntry ? rotationTargetEntry[1].get('rotation') ?? null : null);
        // Key-accurate sweep (contract number): unwrap the clip's own keys about its dominant axis.
        let sweptKeyDegrees = 0;
        if (rotationAxis && rotationTargetEntry) {
            const channel = rotationTargetEntry[1].get('rotation')!;
            let previousAngle: number | null = null;
            for (let key = 0; key < channel.values.length; key += 4) {
                const angle = singleAxisAngle(
                    [channel.values[key], channel.values[key + 1], channel.values[key + 2], channel.values[key + 3]],
                    rotationAxis.axis,
                    rotationAxis.direction,
                );
                if (previousAngle !== null) {
                    let delta = angle - previousAngle;
                    while (delta > 180) delta -= 360;
                    while (delta <= -180) delta += 360;
                    sweptKeyDegrees += delta;
                }
                previousAngle = angle;
            }
        }
        const carriedNodes = rotationTargetNode === null ? new Set<number>() : subtreeMeshNodes(json, rotationTargetNode);
        const carriedMeshNames = [...carriedNodes]
            .map((index) => nodes[index]?.name ?? '')
            .filter((name) => name.length > 0)
            .sort();
        const animationRestWorld = worldMatricesAtTime(json, new Map(), null);
        const jointOrigin =
            rotationTargetNode === null
                ? null
                : matrixTransformPoint(
                      animationRestWorld.get(rotationTargetNode) ?? matrixFromTrs([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]),
                      [0, 0, 0],
                  );
        let carriedOrbitRadius = 0;
        if (jointOrigin) {
            for (const index of carriedNodes) {
                const matrix = animationRestWorld.get(index);
                if (!matrix) continue;
                const origin = matrixTransformPoint(matrix, [0, 0, 0]);
                carriedOrbitRadius = Math.max(
                    carriedOrbitRadius,
                    Math.hypot(origin[0] - jointOrigin[0], origin[2] - jointOrigin[2]),
                );
            }
        }
        let carriedOrbitDegrees = 0;
        let previousAzimuth: number | null = null;
        let carriedOrbitRadiusMin = Infinity;
        let carriedOrbitRadiusMax = 0;
        let subtreeMaxYStart = 0;
        let subtreeMaxYPeak = -Infinity;
        let subtreeMaxYEnd = 0;
        let rotationXAtSubtreePeak = 0;
        let rotationXAtSubtreeMin = 0;
        let subtreePeak = -Infinity;
        let subtreeMin = Infinity;

        for (const [sampleIndex, time] of sweepTimes.entries()) {
            const world = worldMatricesAtTime(json, targets, time);
            const sampleBounds = sceneBoundsVertices(json, reader, vertexCache, world);
            const maxY = boxIsValid(sampleBounds) ? sampleBounds.max[1] : 0;
            if (sampleIndex === 0) maxYStart = maxY;
            maxYPeak = Math.max(maxYPeak, maxY);
            if (sampleIndex === sweepTimes.length - 1) maxYEnd = maxY;

            // Rotation sweep of the first rotation channel (the authored clips drive one rotation node
            // each, so "first" is unambiguous).
            let rotationX = 0;
            if (rotationTargetEntry) {
                const channel = rotationTargetEntry[1].get('rotation')!;
                if (channel.values.length >= 4) {
                    const quaternion = sampleChannel(
                        channel.times,
                        channel.values,
                        4,
                        channel.interpolation,
                        time,
                    ) as Quaternion;
                    // Signed angle about the node's X axis, exactly the number an auditor reads off the
                    // quaternion keys (T47: elevation sat at −20°, depression at +6°).
                    rotationX = (2 * Math.atan2(quaternion[0], quaternion[3]) * 180) / Math.PI;
                    // Sweep measured about the clip's dominant axis. T51 replaced the old
                    // quaternion-delta + axis-dot heuristic: it lost a step where the 360° traverse
                    // crossed the ±180° hemisphere and reported 337.7° for a full turn.
                    if (rotationAxis) {
                        const angle = singleAxisAngle(quaternion, rotationAxis.axis, rotationAxis.direction);
                        if (previousSampleAngle !== null) {
                            let delta = angle - previousSampleAngle;
                            while (delta > 180) delta -= 360;
                            while (delta <= -180) delta += 360;
                            sweptDegrees += delta;
                            sweepMinimum = Math.min(sweepMinimum, sweptDegrees);
                            sweepMaximum = Math.max(sweepMaximum, sweptDegrees);
                        }
                        previousSampleAngle = angle;
                    }
                }
            }

            // Carried subtree: bounds + vertex centroid, and the same for the whole scene above.
            if (carriedNodes.size > 0) {
                const subtreeBounds = sceneBoundsVertices(json, reader, vertexCache, world, carriedNodes);
                const subtreeMaxY = boxIsValid(subtreeBounds) ? subtreeBounds.max[1] : 0;
                if (sampleIndex === 0) subtreeMaxYStart = subtreeMaxY;
                if (sampleIndex === sweepTimes.length - 1) subtreeMaxYEnd = subtreeMaxY;
                subtreeMaxYPeak = Math.max(subtreeMaxYPeak, subtreeMaxY);
                if (subtreeMaxY > subtreePeak) {
                    subtreePeak = subtreeMaxY;
                    rotationXAtSubtreePeak = rotationX;
                }
                if (subtreeMaxY < subtreeMin) {
                    subtreeMin = subtreeMaxY;
                    rotationXAtSubtreeMin = rotationX;
                }
                const centroid = vertexCentroid(json, reader, vertexCache, world, carriedNodes);
                if (centroid && jointOrigin) {
                    const dx = centroid[0] - jointOrigin[0];
                    const dz = centroid[2] - jointOrigin[2];
                    const radius = Math.hypot(dx, dz);
                    carriedOrbitRadiusMin = Math.min(carriedOrbitRadiusMin, radius);
                    carriedOrbitRadiusMax = Math.max(carriedOrbitRadiusMax, radius);
                    const azimuth = Math.atan2(dz, dx);
                    if (previousAzimuth !== null) {
                        let delta = azimuth - previousAzimuth;
                        while (delta > Math.PI) delta -= 2 * Math.PI;
                        while (delta < -Math.PI) delta += 2 * Math.PI;
                        carriedOrbitDegrees += (delta * 180) / Math.PI;
                    }
                    previousAzimuth = azimuth;
                }
            }
        }

        animations.push({
            index: animationIndex,
            name: animation.name ?? `animation_${animationIndex}`,
            channels: animation.channels.length,
            targetNodes: [...targetNodes].sort((a, b) => a - b),
            targetPaths: [...targetPaths].sort(),
            duration,
            envelope: boxIsValid(envelope) ? envelope : null,
            sweptDegrees: Math.round(sweptDegrees * 10) / 10,
            sweptKeyDegrees: Math.round(sweptKeyDegrees * 10) / 10,
            sweepRangeDegrees: Math.round((sweepMaximum - sweepMinimum) * 10) / 10,
            sampleCount,
            maxYStart: Math.round(maxYStart * 1000) / 1000,
            maxYPeak: Number.isFinite(maxYPeak) ? Math.round(maxYPeak * 1000) / 1000 : 0,
            maxYEnd: Math.round(maxYEnd * 1000) / 1000,
            rotationTargetNode,
            carriedMeshNames,
            carriedOrbitRadius: Math.round(carriedOrbitRadius * 1000) / 1000,
            carriedOrbitDegrees: Math.round(carriedOrbitDegrees * 10) / 10,
            carriedOrbitRadiusMin: Number.isFinite(carriedOrbitRadiusMin) ? Math.round(carriedOrbitRadiusMin * 1000) / 1000 : 0,
            carriedOrbitRadiusMax: Math.round(carriedOrbitRadiusMax * 1000) / 1000,
            subtreeMaxYStart: Math.round(subtreeMaxYStart * 1000) / 1000,
            subtreeMaxYPeak: Number.isFinite(subtreeMaxYPeak) ? Math.round(subtreeMaxYPeak * 1000) / 1000 : 0,
            subtreeMaxYEnd: Math.round(subtreeMaxYEnd * 1000) / 1000,
            rotationXAtSubtreePeak: Math.round(rotationXAtSubtreePeak * 10) / 10,
            rotationXAtSubtreeMin: Math.round(rotationXAtSubtreeMin * 10) / 10,
        });
    });

    // --- scene bounds ----------------------------------------------------------
    const restWorld = worldMatricesAtTime(json, new Map(), null);
    const bounds = sceneBoundsFor(json, reader, meshBounds, restWorld);
    const boundsWithAnimation = boxIsValid(bounds) ? { min: [...bounds.min], max: [...bounds.max] } as Box3 : boxEmpty();
    for (const animation of animations) {
        if (animation.envelope) boxMerge(boundsWithAnimation, animation.envelope);
    }

    if (!boxIsValid(bounds)) {
        error('scene.noBounds', 'scene bounds could not be computed');
    }

    const size = boxIsValid(bounds) ? boxSize(bounds) : ([0, 0, 0] as Vector3);

    // Origin conventions are per-component: a wheel's origin is its axle (so its geometry
    // legitimately reaches down to −radius) and a body shell floats above the ground because
    // the assembled vehicle rests on the tyres. These are reported as info; the per-asset
    // semantic assertions live in the pipeline stage that knows each asset's role.
    if (boxIsValid(bounds)) {
        info('bounds.origin', `bounds.min.y = ${bounds.min[1].toFixed(4)} m (component origin convention)`, {
            minY: roundVector(bounds.min),
        });
        if (size[1] > 8 || size[1] < 0.02) {
            error('scale.metre', `height ${size[1].toFixed(3)} m is implausible for a metre-scaled component`);
        }
    }

    if (nodeNamesHasCopyright(json)) {
        info('content.provenance', 'asset metadata/copyright string present');
    }

    const nodeNames = (json.nodes ?? []).map((node: GltfNode) => node.name ?? '');

    return {
        file,
        bytes,
        sha256: null,
        container: bin ? 'glb' : 'gltf-json',
        containerNotes: document.notes,
        generator: json.asset.generator ?? null,
        extensionsUsed: json.extensionsUsed ?? [],
        extensionsRequired: json.extensionsRequired ?? [],
        nodeCount: nodes.length,
        meshCount: (json.meshes ?? []).length,
        primitiveCount: primitives.length,
        triangleCount,
        vertexCount,
        materialCount: (json.materials ?? []).length,
        textureCount: (json.textures ?? []).length,
        imageCount: images.length,
        skinCount: (json.skins ?? []).length,
        animationCount: animations.length,
        animations,
        images,
        primitives,
        textureBytes,
        vramBytes,
        bounds: boxIsValid(bounds) ? { min: roundVector(bounds.min), max: roundVector(bounds.max) } : null,
        boundsWithAnimation: boxIsValid(boundsWithAnimation)
            ? { min: roundVector(boundsWithAnimation.min), max: roundVector(boundsWithAnimation.max) }
            : null,
        heightY: size[1],
        rootNodes: [...sceneRoots].sort((a, b) => a - b),
        nodeNames,
        checks,
        ok: !checks.some((check) => check.severity === 'error'),
    };
}

/** Detect a copyright/citation string in asset metadata or node names. */
function nodeNamesHasCopyright(json: GltfJson): boolean {
    const asset = json.asset as { copyright?: string; extras?: unknown };
    if (asset.copyright) return true;
    return Boolean(json.extras && typeof json.extras === 'object');
}

/** Report the centre of the scene bounds (used to check the wheel pivot is at the axle). */
export function boundsCenter(bounds: Box3): Vector3 {
    return boxCenter(bounds);
}
