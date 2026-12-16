// Stage 02b — post-process the car wheel GLB into the shipped clip contract.
//
// Blender exports one glTF animation per animated object, so the wheel arrives as
// `spin`, `spin-reverse`, `steer`. The cinematic runtime addresses animation by clip INDEX and a
// front wheel must roll *and* steer, which needs a single clip carrying channels for both nodes.
// This stage therefore:
//   1. builds `drive-steer` and `drive-steer-reverse` by merging the spin channel (tiled to the 2 s
//      steer duration) with the steer channel;
//   2. fixes the final clip order so indices are contract:
//      0 spin, 1 spin-reverse, 2 drive-steer, 3 drive-steer-reverse, 4 steer;
//   3. rewrites the GLB and records the clip table for the manifests and the verifier.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/02b-car-clips.ts
//
// Outputs: Temp/t43/out/car/car-wheel.glb (rewritten), report/car-clips.json;
//          reconciles report/car-build.json (final export bytes + composite mark flags)

import { join } from 'node:path';
import { composeClips, readSingleChannel } from '../src/glb-edit';
import { parseGlb, serializeGlb } from '../src/gltf';
import { defaultOutputRoot, exists, fileSize, readBytes, readJson, sha256Bytes, writeBytes, writeJson } from '../src/io';

/** Clip order shipped in the wheel GLB; the index is the runtime contract. */
const CLIP_ORDER = ['spin', 'spin-reverse', 'drive-steer', 'drive-steer-reverse', 'steer'];

/** Duration of the steering sweep, which sets the combined clip length. */
const STEER_DURATION = 2;

/**
 * Is the GLB already in the shipped clip contract?
 *
 * T65: `composeClips` appends new accessors/bufferViews for the merged clips but never prunes the
 * ones from an earlier rewrite, so a second run on its own output grew the wheel by ~4.9 KB and
 * invalidated the T55d-verified hash. Re-running this stage must be a no-op on an already-converted
 * GLB; only a raw Blender export (spin/spin-reverse/steer, no merged clips) gets rewritten.
 */
function hasShippedClipContract(document: ReturnType<typeof parseGlb>): boolean {
    const animations = document.json.animations ?? [];
    if (animations.length !== CLIP_ORDER.length) return false;
    if (animations.some((animation, index) => animation.name !== CLIP_ORDER[index])) return false;
    // The merged clips must still carry both a spin and a steer channel and the 2 s steer duration.
    for (const name of ['drive-steer', 'drive-steer-reverse']) {
        const clip = animations.find((animation) => animation.name === name);
        if (!clip || new Set(clip.channels.map((channel) => channel.target.node)).size < 2) return false;
        const duration = Math.max(
            ...clip.samplers.map((sampler) => document.json.accessors?.[sampler.input]?.max?.[0] ?? 0),
        );
        if (Math.abs(duration - STEER_DURATION) > 1e-6) return false;
    }
    return true;
}

/**
 * Bring the Blender-authored `report/car-build.json` back in line with the files this stage and the
 * exporter actually shipped.
 *
 * Two T55d findings live in that report:
 *  - `exports[].bytes` was captured by Blender at export time, so the wheel entry kept the pre-rewrite
 *    size (4,231,816) after this stage rewrote the GLB to 4,237,256 bytes;
 *  - the rim-cap disc entry only set `normalPatched`, leaving the composite `patched` flag false while
 *    the shipped normal map was flat.
 * Reconcile from the final files instead of trusting the earlier writer. The Python fix in
 * `blender/car_split.py` sets `patched` at the source too, so a full re-export stays correct; this
 * pass makes the existing report correct without re-emitting GLBs.
 */
async function reconcileCarBuildReport(root: string): Promise<void> {
    const path = join(root, 'report', 'car-build.json');
    const report = await readJson<{
        exports?: { label: string; bytes: number }[];
        markRegions?: {
            baseColor?: { patched?: boolean };
            normal?: { patched?: boolean; normalPatched?: boolean };
            patched?: boolean;
        }[];
    }>(path);

    // Final byte counts: the caller already wrote the wheel GLB, and the body is untouched by this
    // stage. Resolve by label inside out/car so a stale absolute path in the report cannot mask drift.
    for (const entry of report.exports ?? []) {
        const finalPath = join(root, 'out', 'car', `${entry.label}.glb`);
        if (!(await exists(finalPath))) continue;
        entry.bytes = (await fileSize(finalPath)) ?? entry.bytes;
    }

    // Composite patch flag: both shipped maps must have been rewritten. The disc path historically
    // wrote only `normalPatched`; accept either spelling so old and new reports reconcile identically.
    for (const region of report.markRegions ?? []) {
        const baseColor = region.baseColor?.patched === true;
        const normal = region.normal?.patched === true || region.normal?.normalPatched === true;
        region.patched = baseColor && normal;
    }

    await writeJson(path, report);
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const path = join(root, 'out', 'car', 'car-wheel.glb');
    const document = parseGlb(await readBytes(path));

    // Idempotency gate: a GLB already in the contract is left byte-for-byte untouched (and its
    // existing car-clips report stays valid). This keeps the T55d-verified wheel hash stable across
    // reruns; only a raw Blender export is rewritten.
    if (hasShippedClipContract(document)) {
        await reconcileCarBuildReport(root);
        console.log('[02b] wheel is already in the shipped clip contract; GLB bytes unchanged');
        return;
    }

    // Record what the exporter produced *before* rewriting, so the report shows the raw → shipped map.
    const exported = (document.json.animations ?? []).map((animation) => {
        const nodes = new Set(animation.channels.map((channel) => channel.target.node));
        return { name: animation.name ?? null, channels: animation.channels.length, nodes: [...nodes] };
    });

    const order = composeClips(document, {
        order: CLIP_ORDER,
        combine: {
            'drive-steer': { parts: [{ clip: 'spin', duration: STEER_DURATION }, { clip: 'steer' }] },
            'drive-steer-reverse': { parts: [{ clip: 'spin-reverse', duration: STEER_DURATION }, { clip: 'steer' }] },
        },
    });

    const bytes = serializeGlb(document);
    await writeBytes(path, bytes);

    // Verify the rewrite from the bytes that were actually written, not from the in-memory document.
    const check = parseGlb(bytes);
    const clips = (check.json.animations ?? []).map((animation, index) => {
        const times = animation.samplers.map((sampler) => {
            const accessor = check.json.accessors![sampler.input];
            return accessor.max?.[0] ?? 0;
        });
        return {
            index,
            name: animation.name ?? null,
            channels: animation.channels.length,
            targets: animation.channels.map((channel) => channel.target.path),
            nodes: [...new Set(animation.channels.map((channel) => channel.target.node))],
            durationSeconds: Math.max(0, ...times),
        };
    });
    const spin = readSingleChannel(check, check.json.animations![0]);
    const report = {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/02b-car-clips.ts',
        asset: 'Temp/t43/out/car/car-wheel.glb',
        sha256: sha256Bytes(bytes),
        bytes: bytes.byteLength,
        exportedFromBlender: exported,
        clipOrder: order,
        clips,
        spinSampler: {
            times: spin.times.map((time) => Number(time.toFixed(4))),
            keys: spin.values.length / spin.components,
            interpolation: spin.interpolation,
        },
    };
    await writeJson(join(root, 'report', 'car-clips.json'), report);

    // Reconcile the exporter report after the rewrite: the wheel bytes and the rim-cap flag must
    // describe the bytes on disk, not the pre-rewrite/pre-fix values.
    await reconcileCarBuildReport(root);

    console.log(`[02b] ${clips.length} clip(s) in order: ${clips.map((clip) => `${clip.index}:${clip.name}`).join(', ')}`);
    for (const clip of clips) {
        console.log(`      ${clip.name}: ${clip.channels} channel(s) on node(s) ${clip.nodes.join(',')} — ${clip.durationSeconds}s`);
    }
}

await main();
