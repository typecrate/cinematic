// Accessor decoding/encoding for glTF 2.0.
//
// Decoding is used by the validator to recompute triangle/bounds metrics from the real
// binary payload instead of trusting the exporter's declared min/max.
//
// Encoding is used only if a step needs to assemble a document from scratch; the
// car/tank authoring itself happens in Blender (see `packages/typecrate/cinematic/tools/vehicle-authoring/blender/`)
// because the source assets are `.blend` files.
//
// Alignment rules implemented (glTF 2.0 §3.6.2.4):
// - `bufferView.byteOffset` must be a multiple of the accessor component size; this
//   writer always aligns to 4 bytes, which satisfies every component type.
// - Interleaved accessors (`byteStride`) are read by striding; written accessors are
//   always tightly packed (byteStride unset).
// - Sparse accessors are rejected with a clear error: no exporter we accept emits them
//   and silently mis-reading them would corrupt validation.

import type { GltfAccessor, GltfJson } from './gltf';
import { resolveBuffer } from './gltf';
import { pad4 } from './gltf';

/** glTF component type → byte size. */
export const COMPONENT_BYTES: Record<number, number> = {
    5120: 1, // BYTE
    5121: 1, // UNSIGNED_BYTE
    5122: 2, // SHORT
    5123: 2, // UNSIGNED_SHORT
    5125: 4, // UNSIGNED_INT
    5126: 4, // FLOAT
};

/** glTF accessor type → component count. */
export const TYPE_COMPONENTS: Record<string, number> = {
    SCALAR: 1,
    VEC2: 2,
    VEC3: 3,
    VEC4: 4,
    MAT2: 4,
    MAT3: 9,
    MAT4: 16,
};

/** Read one component from a DataView, returning the raw numeric value. */
function readComponent(view: DataView, offset: number, componentType: number): number {
    switch (componentType) {
        case 5120:
            return view.getInt8(offset);
        case 5121:
            return view.getUint8(offset);
        case 5122:
            return view.getInt16(offset, true);
        case 5123:
            return view.getUint16(offset, true);
        case 5125:
            return view.getUint32(offset, true);
        case 5126:
            return view.getFloat32(offset, true);
        default:
            throw new Error(`readComponent: unsupported componentType ${componentType}`);
    }
}

/** Apply glTF normalisation rules for integer component types. */
function denormalize(value: number, componentType: number): number {
    switch (componentType) {
        case 5120:
            return Math.max(value / 127, -1);
        case 5121:
            return value / 255;
        case 5122:
            return Math.max(value / 32767, -1);
        case 5123:
            return value / 65535;
        default:
            return value;
    }
}

/** Cache of decoded accessors so repeated validation passes stay linear. */
export class AccessorReader {
    private readonly cache = new Map<number, Float64Array>();

    constructor(private readonly json: GltfJson, private readonly bin: Uint8Array | null) {}

    /** Accessor metadata with an explicit error when the index is out of range. */
    accessor(index: number): GltfAccessor {
        const accessor = this.json.accessors?.[index];
        if (!accessor) throw new Error(`AccessorReader: accessors[${index}] missing`);
        return accessor;
    }

    /** Number of elements in an accessor. */
    count(index: number): number {
        return this.accessor(index).count;
    }

    /** Component count for an accessor (VEC3 → 3). */
    components(index: number): number {
        const type = this.accessor(index).type;
        const components = TYPE_COMPONENTS[type];
        if (!components) throw new Error(`AccessorReader: unknown accessor type ${type}`);
        return components;
    }

    /**
     * Decode an accessor into a flat array of `count * components` numbers.
     *
     * Values are denormalised when `normalized` is set so callers can treat every
     * accessor as float. The returned array is cached: callers must not mutate it.
     */
    read(index: number): Float64Array {
        const cached = this.cache.get(index);
        if (cached) return cached;

        const accessor = this.accessor(index);
        if (accessor.sparse) {
            throw new Error(`AccessorReader: accessors[${index}] is sparse; not supported by this pipeline`);
        }
        const componentSize = COMPONENT_BYTES[accessor.componentType];
        const components = this.components(index);
        const count = accessor.count;
        const out = new Float64Array(count * components);

        if (accessor.bufferView === undefined) {
            // Missing bufferView means "all zeros" per spec (used with sparse only).
            this.cache.set(index, out);
            return out;
        }

        const view = this.json.bufferViews?.[accessor.bufferView];
        if (!view) throw new Error(`AccessorReader: bufferViews[${accessor.bufferView}] missing`);
        const bufferBytes = resolveBuffer({ json: this.json, bin: this.bin, notes: [] }, view.buffer);
        const baseOffset = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
        const stride = view.byteStride ?? componentSize * components;
        const dataView = new DataView(bufferBytes.buffer, bufferBytes.byteOffset, bufferBytes.byteLength);

        // Bounds check: the last element must end inside the bufferView.
        const requiredEnd = baseOffset + (count > 0 ? (count - 1) * stride + componentSize * components : 0);
        if (requiredEnd > (view.byteOffset ?? 0) + view.byteLength) {
            throw new Error(
                `AccessorReader: accessors[${index}] overruns bufferViews[${accessor.bufferView}] ` +
                    `(needs ${requiredEnd}, view ends at ${(view.byteOffset ?? 0) + view.byteLength})`,
            );
        }
        if (requiredEnd > bufferBytes.byteLength) {
            throw new Error(`AccessorReader: accessors[${index}] overruns buffer ${view.buffer}`);
        }

        for (let element = 0; element < count; element++) {
            const elementOffset = baseOffset + element * stride;
            for (let component = 0; component < components; component++) {
                const raw = readComponent(dataView, elementOffset + component * componentSize, accessor.componentType);
                out[element * components + component] = accessor.normalized
                    ? denormalize(raw, accessor.componentType)
                    : raw;
            }
        }
        this.cache.set(index, out);
        return out;
    }

    /** Decode an index accessor as integers. */
    readIndices(index: number): Uint32Array {
        const values = this.read(index);
        const out = new Uint32Array(values.length);
        for (let i = 0; i < values.length; i++) out[i] = values[i];
        return out;
    }
}

/**
 * Builder for documents assembled from raw typed arrays.
 *
 * Used for descriptor-side helper assets (and as the write path for any future
 * procedural mesh work); it keeps the BIN chunk packed with 4-byte alignment and
 * fills POSITION min/max automatically, which the validator requires.
 */
export class GltfBuilder {
    readonly json: GltfJson = {
        asset: { version: '2.0', generator: 'noobscript tools/vehicle-authoring GltfBuilder' },
        scene: 0,
        scenes: [{ nodes: [] }],
        nodes: [],
        meshes: [],
        materials: [],
        accessors: [],
        bufferViews: [],
        buffers: [],
        images: [],
        textures: [],
        samplers: [],
        animations: [],
        skins: [],
    };

    // Growable BIN payload: chunks are appended and concatenated on `build()`.
    private readonly chunks: Uint8Array[] = [];
    private binLength = 0;

    /** Append bytes to the BIN payload, returning the new bufferView index. */
    addBufferView(bytes: Uint8Array, options: { target?: number; byteStride?: number } = {}): number {
        // Pad to 4 bytes so every accessor offset is component-aligned.
        const padding = pad4(this.binLength);
        if (padding > 0) {
            this.chunks.push(new Uint8Array(padding));
            this.binLength += padding;
        }
        const byteOffset = this.binLength;
        this.chunks.push(bytes);
        this.binLength += bytes.byteLength;

        this.json.bufferViews!.push({
            buffer: 0,
            byteOffset,
            byteLength: bytes.byteLength,
            ...(options.target !== undefined ? { target: options.target } : {}),
            ...(options.byteStride !== undefined ? { byteStride: options.byteStride } : {}),
        });
        return this.json.bufferViews!.length - 1;
    }

    /**
     * Add a typed-array accessor.
     *
     * `values` is a flat array of `count * components` numbers, converted to the target
     * component type. POSITION (VEC3 FLOAT) accessors get min/max computed from the
     * actual data, matching what the validator recomputes.
     */
    addAccessor(
        values: ArrayLike<number>,
        options: {
            type: GltfAccessor['type'];
            componentType?: number;
            normalized?: boolean;
            name?: string;
            withBounds?: boolean;
            target?: number;
        },
    ): number {
        const componentType = options.componentType ?? 5126;
        const components = TYPE_COMPONENTS[options.type];
        const count = values.length / components;
        if (!Number.isInteger(count)) {
            throw new Error(`GltfBuilder.addAccessor: ${values.length} values is not a multiple of ${components}`);
        }

        // Materialise into the smallest typed array that matches the component type.
        let bytes: Uint8Array;
        let typed: Float32Array | Uint32Array | Uint16Array | Uint8Array | Int16Array | Int8Array;
        switch (componentType) {
            case 5126: {
                typed = new Float32Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            case 5125: {
                typed = new Uint32Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            case 5123: {
                typed = new Uint16Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            case 5121: {
                typed = new Uint8Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            case 5122: {
                typed = new Int16Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            case 5120: {
                typed = new Int8Array(values);
                bytes = new Uint8Array(typed.buffer.slice(0));
                break;
            }
            default:
                throw new Error(`GltfBuilder.addAccessor: unsupported componentType ${componentType}`);
        }

        const bufferView = this.addBufferView(bytes, {
            ...(options.target !== undefined ? { target: options.target } : {}),
        });

        const accessor: GltfAccessor = {
            bufferView,
            componentType,
            count,
            type: options.type,
            ...(options.normalized ? { normalized: true as const } : {}),
            ...(options.name ? { name: options.name } : {}),
        };

        // Bounds are only meaningful for float position-like data; index accessors must
        // not carry min/max (spec forbids it for non-POSITION targets in practice).
        if (options.withBounds) {
            const min = new Array<number>(components).fill(Infinity);
            const max = new Array<number>(components).fill(-Infinity);
            for (let element = 0; element < count; element++) {
                for (let component = 0; component < components; component++) {
                    const value = values[element * components + component];
                    if (value < min[component]) min[component] = value;
                    if (value > max[component]) max[component] = value;
                }
            }
            accessor.min = min;
            accessor.max = max;
        }

        this.json.accessors!.push(accessor);
        return this.json.accessors!.length - 1;
    }

    /** Add a PNG/JPEG image from raw bytes, returning the image index. */
    addImage(bytes: Uint8Array, mimeType: 'image/png' | 'image/jpeg', name?: string): number {
        const bufferView = this.addBufferView(bytes);
        this.json.images!.push({
            bufferView,
            mimeType,
            ...(name ? { name } : {}),
        });
        return this.json.images!.length - 1;
    }

    /** Add a texture referencing an image with explicit sampler parameters. */
    addTexture(
        source: number,
        options: { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number; name?: string } = {},
    ): number {
        const samplerIndex = this.json.samplers!.length;
        this.json.samplers!.push({
            magFilter: options.magFilter ?? 9729, // LINEAR
            minFilter: options.minFilter ?? 9987, // LINEAR_MIPMAP_LINEAR
            wrapS: options.wrapS ?? 10497, // REPEAT
            wrapT: options.wrapT ?? 10497,
        });
        this.json.textures!.push({ sampler: samplerIndex, source, ...(options.name ? { name: options.name } : {}) });
        return this.json.textures!.length - 1;
    }

    /** Add a node and register it as a scene root. */
    addRootNode(node: Record<string, unknown>): number {
        this.json.nodes!.push(node as never);
        this.json.scenes![0].nodes!.push(this.json.nodes!.length - 1);
        return this.json.nodes!.length - 1;
    }

    /** Finalise: pack BIN, declare buffer length, return document. */
    build(): { json: GltfJson; bin: Uint8Array } {
        const bin = new Uint8Array(this.binLength);
        let offset = 0;
        for (const chunk of this.chunks) {
            bin.set(chunk, offset);
            offset += chunk.byteLength;
        }
        this.json.buffers = [{ byteLength: bin.byteLength }];
        // Empty optional arrays are removed so the output document stays minimal.
        for (const key of ['images', 'textures', 'samplers', 'animations', 'skins', 'cameras'] as const) {
            if (Array.isArray(this.json[key]) && (this.json[key] as unknown[]).length === 0) delete this.json[key];
        }
        return { json: this.json, bin };
    }
}
