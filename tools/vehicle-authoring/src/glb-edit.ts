// Bounded glTF document editing used after Blender export.
//
// Why this exists: the cinematic runtime addresses animation by CLIP INDEX inside one GLB
// (`AssemblyAnimationState.clip`), and Blender's exporter can only emit one glTF animation per NLA
// track, i.e. one animation per animated *object*. The car wheel needs two things the exporter
// cannot produce directly:
//   1. a stable, authored clip order (`spin`, `spin-reverse`, `drive-steer`, `drive-steer-reverse`,
//      `steer`) so clip indices are contract, not accident;
//   2. a combined clip whose channels target BOTH the steering node and the spinning node, because a
//      front wheel that rolls and steers at the same time is two channels on two nodes.
//
// Everything here is deliberately minimal: append float accessors to the existing BIN chunk and
// rewrite `animations`. No new buffers, no re-encoding of meshes or images.

import type { GlbDocument, GltfAccessor, GltfAnimation, GltfJson } from './gltf';
import { pad4 } from './gltf';

/** Append a tightly packed FLOAT accessor to buffer 0 and return its index. */
export function appendFloatAccessor(
    document: GlbDocument,
    values: ArrayLike<number>,
    type: GltfAccessor['type'],
    options: { withBounds?: boolean } = {},
): number {
    const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[type];
    const count = values.length / components;
    if (!Number.isInteger(count)) {
        throw new Error(`appendFloatAccessor: ${values.length} values is not a multiple of ${components}`);
    }

    const bin = document.bin ?? new Uint8Array(0);
    const padding = pad4(bin.byteLength);
    const byteOffset = bin.byteLength + padding;
    const bytes = new Float32Array(values);
    const grown = new Uint8Array(byteOffset + bytes.byteLength);
    grown.set(bin, 0);
    grown.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), byteOffset);

    const json: GltfJson = document.json;
    json.bufferViews = json.bufferViews ?? [];
    json.accessors = json.accessors ?? [];
    json.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength });
    const accessor: GltfAccessor = {
        bufferView: json.bufferViews.length - 1,
        componentType: 5126,
        count,
        type,
    };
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
    json.accessors.push(accessor);
    json.buffers = [{ byteLength: grown.byteLength }];
    document.bin = grown;
    return json.accessors.length - 1;
}

/** Read an animation sampler's times/values through the accessor reader passed in. */
export type ClipSampler = { times: number[]; values: number[]; components: number; interpolation: string };

/** Extract the single channel of a one-channel animation (the shape our authored clips use). */
export function readSingleChannel(document: GlbDocument, animation: GltfAnimation): ClipSampler {
    return readSampler(document, animation, 0);
}

/** Read sampler `index` of `animation` as plain number arrays. */
export function readSampler(document: GlbDocument, animation: GltfAnimation, index: number): ClipSampler {
    const sampler = animation.samplers[index];
    if (!sampler) throw new Error(`readSampler: animation ${animation.name ?? '?'} has no sampler ${index}`);
    const components = {
        SCALAR: 1,
        VEC2: 2,
        VEC3: 3,
        VEC4: 4,
        MAT2: 4,
        MAT3: 9,
        MAT4: 16,
    }[document.json.accessors![sampler.output].type];
    if (!components) throw new Error('readSampler: unsupported accessor type');
    return {
        times: [...readAccessorValues(document, sampler.input)],
        values: [...readAccessorValues(document, sampler.output)],
        components,
        interpolation: sampler.interpolation ?? 'LINEAR',
    };
}

/** Minimal accessor read (FLOAT only) — the authored clips are all FLOAT. */
function readAccessorValues(document: GlbDocument, index: number): Float64Array {
    const accessor = document.json.accessors![index];
    if (accessor.componentType !== 5126) {
        throw new Error(`readAccessorValues: accessor ${index} is not FLOAT (${accessor.componentType})`);
    }
    const view = document.json.bufferViews![accessor.bufferView!];
    const bin = document.bin!;
    const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[accessor.type]!;
    const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = view.byteStride ?? components * 4;
    const out = new Float64Array(accessor.count * components);
    const view32 = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    for (let element = 0; element < accessor.count; element++) {
        for (let component = 0; component < components; component++) {
            out[element * components + component] = view32.getFloat32(start + element * stride + component * 4, true);
        }
    }
    return out;
}

/**
 * Tile a sampler to `duration` seconds, preserving its angular sweep.
 *
 * The spin clip is 1 s and the steer clip is 2 s. Concatenating the spin cycle twice — with the
 * second copy's quaternions negated, which is the same rotation but keeps spherical interpolation on
 * the short arc — yields a 2 s clip in which the wheel turns twice while the steering sweeps once.
 */
export function tileSampler(sampler: ClipSampler, duration: number): ClipSampler {
    const firstTime = sampler.times[0];
    const lastTime = sampler.times[sampler.times.length - 1];
    const cycle = lastTime - firstTime;
    if (cycle <= 0) throw new Error('tileSampler: zero-length source clip');
    const repeats = Math.max(1, Math.round(duration / cycle));

    const times: number[] = [];
    const values: number[] = [];
    for (let repeat = 0; repeat < repeats; repeat++) {
        const offset = cycle * repeat;
        // The first key of a repeat is the previous repeat's last key when values are continuous; here
        // the cycle ends at a full turn (quaternion −identity), so skipping the shared endpoint avoids
        // a duplicate timestamp.
        const start = repeat === 0 ? 0 : 1;
        for (let key = start; key < sampler.times.length; key++) {
            times.push(Number((sampler.times[key] - firstTime + offset).toFixed(6)));
            const sign = repeat % 2 === 0 ? 1 : -1;
            for (let component = 0; component < sampler.components; component++) {
                values.push(sampler.values[key * sampler.components + component] * sign);
            }
        }
    }
    return { times, values, components: sampler.components, interpolation: sampler.interpolation };
}

/** Build one animation from explicit channels (target node + path + sampler). */
export type ChannelSpec = {
    node: number;
    path: 'translation' | 'rotation' | 'scale';
    sampler: ClipSampler;
};

/** Create an animation document entry, appending its accessors. */
export function createAnimation(document: GlbDocument, name: string, channels: ChannelSpec[]): GltfAnimation {
    const samplers = channels.map((channel) => ({
        input: appendFloatAccessor(document, channel.sampler.times, 'SCALAR', { withBounds: true }),
        output: appendFloatAccessor(
            document,
            channel.sampler.values,
            channel.sampler.components === 4 ? 'VEC4' : channel.sampler.components === 3 ? 'VEC3' : 'SCALAR',
        ),
        interpolation: channel.sampler.interpolation as 'LINEAR',
    }));
    return {
        name,
        samplers,
        channels: channels.map((channel, index) => ({
            sampler: index,
            target: { node: channel.node, path: channel.path },
        })),
    };
}

/**
 * Rename and reorder a document's animations, creating combined clips from parts.
 *
 * `order` lists the final clip names in index order. `combine` maps a new clip name to the source
 * clips whose channels it merges; `tile` optionally stretches a merged channel to a duration.
 */
export function composeClips(
    document: GlbDocument,
    options: {
        order: string[];
        combine?: Record<string, { parts: { clip: string; duration?: number }[] }>;
    },
): string[] {
    const existing = new Map<string, GltfAnimation>();
    for (const animation of document.json.animations ?? []) {
        if (animation.name) existing.set(animation.name, animation);
    }

    const built: GltfAnimation[] = [];
    for (const name of options.order) {
        const recipe = options.combine?.[name];
        if (recipe) {
            const channels: ChannelSpec[] = [];
            for (const part of recipe.parts) {
                const source = existing.get(part.clip);
                if (!source) throw new Error(`composeClips: source clip ${part.clip} missing for ${name}`);
                source.channels.forEach((channel, index) => {
                    if (channel.target.node === undefined) throw new Error(`composeClips: ${part.clip} channel ${index} has no node`);
                    let sampler = readSampler(document, source, channel.sampler);
                    if (part.duration) sampler = tileSampler(sampler, part.duration);
                    channels.push({ node: channel.target.node, path: channel.target.path as ChannelSpec['path'], sampler });
                });
            }
            built.push(createAnimation(document, name, channels));
            continue;
        }
        const source = existing.get(name);
        if (!source) throw new Error(`composeClips: clip ${name} missing from the export`);
        built.push({ ...source, name });
    }
    document.json.animations = built;
    return built.map((animation) => animation.name!);
}
