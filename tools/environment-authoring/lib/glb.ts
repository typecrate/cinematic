/**
 * GLB inspector + validator for environment components (T38).
 *
 * The report describes the bytes that would ship, not the Blender scene that
 * produced them: container chunks, node hierarchy, world bounds in metres,
 * triangles/vertices per primitive, UV/normal/tangent presence, PBR material
 * slots, embedded image dimensions, uncompressed VRAM estimate and a
 * geometry-only fingerprint that stays stable across Blender runs.
 *
 * Environment-specific assertions (unlike the character pipeline):
 *   - no skins, no animations, no cameras and no punctual lights: this task
 *     ships static scene content only, animation is runtime work;
 *   - every primitive must carry POSITION, NORMAL and TEXCOORD_0, because terrain
 *     and scatter content is lit and UV-tiled at runtime;
 *   - TANGENT is optional (rock/terrain normals come from the normal map), but the
 *     validator records which files have it so the runtime can pick a shader;
 *   - the triangle total must match the recipe budget within tolerance.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assert, round, sha256Buffer, sha256File } from './util';
import type { Vec3 } from './scene';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

type Accessor = { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] };
type BufferView = { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number };
type Image = { name?: string; mimeType?: string; bufferView?: number; uri?: string };
type Texture = { sampler?: number; source?: number; name?: string };
export type GltfMaterial = {
    name?: string;
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    alphaCutoff?: number;
    doubleSided?: boolean;
    pbrMetallicRoughness?: {
        baseColorFactor?: number[];
        baseColorTexture?: { index: number };
        metallicFactor?: number;
        roughnessFactor?: number;
        metallicRoughnessTexture?: { index: number };
    };
    normalTexture?: { index: number; scale?: number };
    occlusionTexture?: { index: number; strength?: number };
};
type Primitive = { attributes: Record<string, number>; indices?: number; material?: number; mode?: number };
type Mesh = { name?: string; primitives: Primitive[] };
type Node = { name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] };
export type Gltf = {
    asset: { version: string; generator?: string };
    scene?: number;
    scenes?: Array<{ name?: string; nodes?: number[] }>;
    nodes?: Node[];
    meshes?: Mesh[];
    materials?: GltfMaterial[];
    textures?: Texture[];
    images?: Image[];
    accessors?: Accessor[];
    bufferViews?: BufferView[];
    buffers?: Array<{ byteLength: number; uri?: string }>;
    skins?: unknown[];
    animations?: unknown[];
    cameras?: unknown[];
    extensionsUsed?: string[];
    extensionsRequired?: string[];
    extras?: Record<string, unknown>;
};

export type PrimitiveRow = {
    primitiveIndex: number;
    material: string | null;
    attributes: string[];
    hasTangent: boolean;
    vertexCount: number;
    indexCount: number | null;
    triangles: number;
    bounds: { min: Vec3; max: Vec3 } | null;
};

export type MeshRow = {
    meshIndex: number;
    name: string;
    nodeNames: string[];
    primitives: PrimitiveRow[];
};

export type MaterialRow = {
    index: number;
    name: string;
    alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
    alphaCutoff: number | null;
    doubleSided: boolean;
    baseColorTexture: string | null;
    normalTexture: string | null;
    metallicRoughnessTexture: string | null;
    occlusionTexture: string | null;
    metallicFactor: number;
    roughnessFactor: number;
};

export type ImageRow = { index: number; name: string; mimeType: string; bytes: number; width: number; height: number; sha256: string };

export type GlbReport = {
    path: string;
    component: string;
    file: { bytes: number; sha256: string; chunks: Array<{ type: number; length: number }> };
    asset: { version: string; generator: string | null };
    counts: Record<string, number>;
    hierarchy: string[];
    rootNodes: string[];
    worldBounds: { min: Vec3; max: Vec3 };
    sizeMeters: Vec3;
    meshes: MeshRow[];
    materials: MaterialRow[];
    images: ImageRow[];
    totals: { vertices: number; triangles: number };
    embeddedTextureBytes: number;
    /** RGBA8 + full mip chain estimate; the number a WebGL2 upload actually costs. */
    vramBytesUncompressed: number;
    structuralSha256: string;
    warnings: string[];
};

export function parseGlb(path: string): { bytes: Buffer; gltf: Gltf; bin: Buffer; chunks: Array<{ type: number; length: number }> } {
    const bytes = readFileSync(path);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert(view.getUint32(0, true) === GLB_MAGIC, `${path}: not a GLB (bad magic)`);
    assert(view.getUint32(4, true) === 2, `${path}: GLB version is not 2`);
    assert(view.getUint32(8, true) === bytes.length, `${path}: declared length ${view.getUint32(8, true)} != file size ${bytes.length}`);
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
    const stride = bufferView.byteStride ?? components * componentBytes;
    const base = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const rows: number[][] = [];
    for (let element = 0; element < accessor.count; element += 1) {
        const row: number[] = [];
        for (let component = 0; component < components; component += 1) {
            const at = base + element * stride + component * componentBytes;
            if (accessor.componentType === 5126) row.push(data.getFloat32(at, true));
            else if (accessor.componentType === 5121) row.push(data.getUint8(at));
            else if (accessor.componentType === 5123) row.push(data.getUint16(at, true));
            else if (accessor.componentType === 5125) row.push(data.getUint32(at, true));
            else throw new Error(`component type ${accessor.componentType}`);
        }
        rows.push(row);
    }
    return rows;
}

function imageInfo(bin: Buffer, bufferView: BufferView): { mimeType: string; bytes: number; width: number; height: number; sha256: string } {
    const start = bufferView.byteOffset ?? 0;
    const data = bin.subarray(start, start + bufferView.byteLength);
    const sha256 = sha256Buffer(data);
    if (data[0] === 0x89 && data.toString('ascii', 1, 4) === 'PNG') {
        return { mimeType: 'image/png', bytes: data.length, width: data.readUInt32BE(16), height: data.readUInt32BE(20), sha256 };
    }
    if (data[0] === 0xff && data[1] === 0xd8) {
        let at = 2;
        while (at < data.length - 1) {
            if (data[at] !== 0xff) {
                at += 1;
                continue;
            }
            const marker = data[at + 1] ?? 0;
            const length = data.readUInt16BE(at + 2);
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
                return { mimeType: 'image/jpeg', bytes: data.length, height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7), sha256 };
            }
            at += 2 + length;
        }
        throw new Error('JPEG SOF marker not found');
    }
    throw new Error(`unrecognized embedded image signature ${data.subarray(0, 8).toString('hex')}`);
}

type Mat4 = number[];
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
    return [matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12], matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13], matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]];
}

/** Geometry fingerprint: sorted rounded triangles per mesh, stable across exporter runs. */
function structuralFingerprint(gltf: Gltf, bin: Buffer, decimals: number): string {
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
            const material = primitive.material !== undefined ? gltf.materials?.[primitive.material]?.name ?? '' : '';
            for (let at = 0; at + 2 < indices.length; at += 3) {
                const corners = [indices[at][0], indices[at + 1][0], indices[at + 2][0]].map((index) => {
                    const point = positions[index];
                    return [round(point[0], decimals), round(point[1], decimals), round(point[2], decimals)];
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

export type Expectation = {
    /** Maximum triangles allowed (recipe target × tolerance). */
    maxTriangles: number;
    /** Minimum triangles; catches an over-aggressive decimate. */
    minTriangles: number;
    /** Bounds height sanity window in metres (asset must be plausible). */
    minHeightMeters?: number;
    maxHeightMeters?: number;
    /** Expected material count for terrain (bands) and assets. */
    expectedMaterials?: number;
};

export function inspectGlb(path: string, component: string, expectation: Expectation): GlbReport {
    const { bytes, gltf, bin, chunks } = parseGlb(path);
    const nodes = gltf.nodes ?? [];
    const meshes = gltf.meshes ?? [];
    const materials = gltf.materials ?? [];
    const world = worldMatrices(gltf);
    const warnings: string[] = [];

    const images = (gltf.images ?? []).map((image, index) => {
        assert(image.bufferView !== undefined, `${component}: image ${index} is external (${image.uri ?? 'no uri'})`);
        const bufferView = gltf.bufferViews?.[image.bufferView];
        assert(bufferView !== undefined, `${component}: image ${index} has no bufferView`);
        return { index, name: image.name ?? `image${index}`, ...imageInfo(bin, bufferView) };
    });
    const textures = (gltf.textures ?? []).map((texture, index) => ({
        index,
        name: texture.name ?? `texture${index}`,
        image: texture.source !== undefined ? images.find((image) => image.index === texture.source)?.name ?? null : null
    }));

    const meshRows: MeshRow[] = meshes.map((mesh, meshIndex) => {
        const nodeIndices = nodes.map((node, index) => ({ node, index })).filter((entry) => entry.node.mesh === meshIndex);
        const primitives = mesh.primitives.map((primitive, primitiveIndex) => {
            const positionAccessor = gltf.accessors?.[primitive.attributes['POSITION']];
            assert(positionAccessor !== undefined, `${component}: ${mesh.name ?? meshIndex} primitive ${primitiveIndex} has no POSITION`);
            const indexAccessor = primitive.indices !== undefined ? gltf.accessors?.[primitive.indices] : undefined;
            const vertexCount = positionAccessor.count;
            const triangles = Math.floor((indexAccessor?.count ?? vertexCount) / 3);
            const worldMatrix = nodeIndices[0] !== undefined ? world[nodeIndices[0].index] : identity();
            let bounds: { min: Vec3; max: Vec3 } | null = null;
            if (positionAccessor.min !== undefined && positionAccessor.max !== undefined) {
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
                attributes: Object.keys(primitive.attributes ?? {}),
                hasTangent: 'TANGENT' in (primitive.attributes ?? {}),
                vertexCount,
                indexCount: indexAccessor?.count ?? null,
                triangles,
                bounds
            };
        });
        return { meshIndex, name: mesh.name ?? `mesh${meshIndex}`, nodeNames: nodeIndices.map((entry) => entry.node.name ?? `node${entry.index}`), primitives };
    });

    const materialRows: MaterialRow[] = materials.map((material, index) => ({
        index,
        name: material.name ?? `material${index}`,
        alphaMode: material.alphaMode ?? 'OPAQUE',
        alphaCutoff: material.alphaCutoff ?? null,
        doubleSided: material.doubleSided ?? false,
        baseColorTexture: material.pbrMetallicRoughness?.baseColorTexture !== undefined ? textures[material.pbrMetallicRoughness.baseColorTexture.index]?.image ?? null : null,
        normalTexture: material.normalTexture !== undefined ? textures[material.normalTexture.index]?.image ?? null : null,
        metallicRoughnessTexture: material.pbrMetallicRoughness?.metallicRoughnessTexture !== undefined ? textures[material.pbrMetallicRoughness.metallicRoughnessTexture.index]?.image ?? null : null,
        occlusionTexture: material.occlusionTexture !== undefined ? textures[material.occlusionTexture.index]?.image ?? null : null,
        metallicFactor: material.pbrMetallicRoughness?.metallicFactor ?? 1,
        roughnessFactor: material.pbrMetallicRoughness?.roughnessFactor ?? 1
    }));

    const childNodes = new Set<number>();
    nodes.forEach((node) => node.children?.forEach((child) => childNodes.add(child)));
    const rootNodeIndices = nodes.map((_, index) => index).filter((index) => !childNodes.has(index));
    const hierarchy: string[] = [];
    const visit = (index: number, depth: number): void => {
        const node = nodes[index];
        hierarchy.push(`${'  '.repeat(depth)}${node.name ?? `node${index}`}${node.mesh !== undefined ? ` [mesh:${node.mesh}]` : ''}`);
        node.children?.forEach((child) => visit(child, depth + 1));
    };
    rootNodeIndices.forEach((index) => visit(index, 0));

    const allBounds = meshRows.flatMap((mesh) => mesh.primitives.map((primitive) => primitive.bounds)).filter((bounds): bounds is { min: Vec3; max: Vec3 } => bounds !== null);
    assert(allBounds.length > 0, `${component}: no primitive bounds`);
    const worldBounds = {
        min: [0, 1, 2].map((axis) => round(Math.min(...allBounds.map((bounds) => bounds.min[axis])), 4)) as Vec3,
        max: [0, 1, 2].map((axis) => round(Math.max(...allBounds.map((bounds) => bounds.max[axis])), 4)) as Vec3
    };
    const sizeMeters: Vec3 = [round(worldBounds.max[0] - worldBounds.min[0], 4), round(worldBounds.max[1] - worldBounds.min[1], 4), round(worldBounds.max[2] - worldBounds.min[2], 4)];

    const totals = {
        vertices: meshRows.reduce((total, mesh) => total + mesh.primitives.reduce((sum, primitive) => sum + primitive.vertexCount, 0), 0),
        triangles: meshRows.reduce((total, mesh) => total + mesh.primitives.reduce((sum, primitive) => sum + primitive.triangles, 0), 0)
    };

    const report: GlbReport = {
        path,
        component,
        file: { bytes: bytes.length, sha256: sha256File(path), chunks },
        asset: { version: gltf.asset.version, generator: gltf.asset.generator ?? null },
        counts: {
            scenes: gltf.scenes?.length ?? 0,
            nodes: nodes.length,
            meshes: meshes.length,
            materials: materials.length,
            textures: textures.length,
            images: images.length,
            skins: gltf.skins?.length ?? 0,
            animations: gltf.animations?.length ?? 0,
            cameras: gltf.cameras?.length ?? 0
        },
        hierarchy,
        rootNodes: rootNodeIndices.map((index) => nodes[index]?.name ?? `node${index}`),
        worldBounds,
        sizeMeters,
        meshes: meshRows,
        materials: materialRows,
        images,
        totals,
        embeddedTextureBytes: images.reduce((total, image) => total + image.bytes, 0),
        vramBytesUncompressed: images.reduce((total, image) => total + image.width * image.height * 4 * (4 / 3), 0),
        structuralSha256: structuralFingerprint(gltf, bin, 10000),
        warnings
    };

    // --- Assertions ---------------------------------------------------------
    assert(report.asset.version === '2.0', `${component}: glTF version ${report.asset.version}`);
    assert(report.counts.scenes === 1, `${component}: expected 1 scene, got ${report.counts.scenes}`);
    assert(report.counts.skins === 0, `${component}: unexpected skin (environment content is static)`);
    assert(report.counts.animations === 0, `${component}: unexpected animation (wind/wave animation is runtime work)`);
    assert(report.counts.cameras === 0, `${component}: GLB contains a camera`);
    assert(!(gltf.extensionsUsed ?? []).includes('KHR_lights_punctual'), `${component}: GLB contains punctual lights`);
    assert(totals.triangles <= expectation.maxTriangles, `${component}: ${totals.triangles} triangles exceed the ${expectation.maxTriangles} budget`);
    assert(totals.triangles >= expectation.minTriangles, `${component}: only ${totals.triangles} triangles, below the ${expectation.minTriangles} floor (over-decimated?)`);
    if (expectation.expectedMaterials !== undefined) {
        assert(materialRows.length === expectation.expectedMaterials, `${component}: ${materialRows.length} materials, expected ${expectation.expectedMaterials}`);
    }
    if (expectation.minHeightMeters !== undefined && expectation.maxHeightMeters !== undefined) {
        assert(
            sizeMeters[1] >= expectation.minHeightMeters && sizeMeters[1] <= expectation.maxHeightMeters,
            `${component}: height ${sizeMeters[1]} m outside [${expectation.minHeightMeters}, ${expectation.maxHeightMeters}] — metre scale is wrong`
        );
    }
    for (const mesh of meshRows) {
        for (const primitive of mesh.primitives) {
            assert(primitive.attributes.includes('POSITION'), `${component}: ${mesh.name} primitive ${primitive.primitiveIndex} missing POSITION`);
            assert(primitive.attributes.includes('NORMAL'), `${component}: ${mesh.name} primitive ${primitive.primitiveIndex} missing NORMAL`);
            assert(primitive.attributes.includes('TEXCOORD_0'), `${component}: ${mesh.name} primitive ${primitive.primitiveIndex} missing TEXCOORD_0`);
            assert(primitive.indexCount !== null, `${component}: ${mesh.name} primitive ${primitive.primitiveIndex} is not indexed`);
            assert(primitive.bounds !== null, `${component}: ${mesh.name} primitive ${primitive.primitiveIndex} missing POSITION min/max`);
            if (primitive.material === null) warnings.push(`${mesh.name}: primitive ${primitive.primitiveIndex} has no material`);
        }
        if (!mesh.primitives.some((primitive) => primitive.hasTangent)) warnings.push(`${mesh.name}: no TANGENT attribute (normal map uses derived tangents)`);
    }
    // Every PBR slot must resolve to an embedded image; an external uri would make
    // the GLB non-self-contained and break the runtime's single-file fetch.
    for (const material of materialRows) {
        if (material.baseColorTexture === null) warnings.push(`${material.name}: no base colour texture (factor-only material)`);
    }
    return report;
}
