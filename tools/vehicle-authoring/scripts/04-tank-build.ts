// Stage 04 — build the tank components with Blender, then pin the turret+gun clip order.
//
// Runs `blender/tank_build.py`: a procedural hard-surface T-34/85 authored from published
// dimensions, split into six components (hull, turret+gun, road wheel, sprocket, idler, track run)
// with authored clips on everything that moves. The gun is part of the turret GLB (T51) so the yaw
// clip carries it.
//
// Blender exports one glTF animation per animated object/track, and the runtime addresses clips by
// INDEX, so the combined turret asset's clip order is contract: 0 yaw, 1 pitch. This stage rewrites
// the exported animation list into that order (a no-op when the exporter already emitted it) and
// records the table for the manifests and verifier.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/04-tank-build.ts
//
// Outputs (under Temp/t43/):
//   out/tank/*.glb, work/tank/tex/*.png, report/tank-build.json, report/tank-clips.json

import { basename, join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { blenderLogTail, prepareBlenderEnvironment, runBlender } from '../src/blender';
import { composeClips } from '../src/glb-edit';
import { parseGlb, serializeGlb } from '../src/gltf';
import { defaultOutputRoot, ensureDir, listFiles, readBytes, repoRoot, resolveBlender, sha256Bytes, writeBytes, writeJson } from '../src/io';

/** Clip order shipped in the combined turret+gun GLB; the index is the runtime contract. */
const TURRET_CLIP_ORDER = ['yaw', 'pitch'];

/** GLBs this stage owns; anything else in `out/tank` is stale (T51 removed tank-gun.glb). */
const TANK_GLB_FILES = [
    'tank-hull.glb',
    'tank-turret.glb',
    'tank-road-wheel.glb',
    'tank-sprocket.glb',
    'tank-idler.glb',
    'tank-track.glb',
];

/** Prune GLBs a previous iteration emitted, so no stale component is inspected or shipped. */
async function pruneStaleGlbs(root: string): Promise<string[]> {
    const removed: string[] = [];
    for (const file of await listFiles(join(root, 'out', 'tank'), (path) => path.endsWith('.glb'))) {
        const name = basename(file);
        if (TANK_GLB_FILES.includes(name)) continue;
        await unlink(file);
        removed.push(name);
    }
    return removed;
}

/** Post-process the combined turret GLB and record its clip table. */
async function pinTurretClipOrder(root: string): Promise<void> {
    const path = join(root, 'out', 'tank', 'tank-turret.glb');
    const document = parseGlb(await readBytes(path));
    const exported = (document.json.animations ?? []).map((animation) => ({
        name: animation.name ?? null,
        channels: animation.channels.length,
        nodes: [...new Set(animation.channels.map((channel) => channel.target.node))],
    }));
    const order = composeClips(document, { order: TURRET_CLIP_ORDER });
    const bytes = serializeGlb(document);
    await writeBytes(path, bytes);

    // Verify the rewrite from the bytes that were written, not from the in-memory document.
    const check = parseGlb(bytes);
    const clips = (check.json.animations ?? []).map((animation, index) => ({
        index,
        name: animation.name ?? null,
        channels: animation.channels.length,
        nodes: [...new Set(animation.channels.map((channel) => channel.target.node))],
        durationSeconds: Math.max(
            0,
            ...animation.samplers.map((sampler) => check.json.accessors![sampler.input].max?.[0] ?? 0),
        ),
    }));
    await writeJson(join(root, 'report', 'tank-clips.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/04-tank-build.ts',
        asset: 'Temp/t43/out/tank/tank-turret.glb',
        sha256: sha256Bytes(bytes),
        bytes: bytes.byteLength,
        exportedFromBlender: exported,
        clipOrder: order,
        clips,
    });
    console.log(`[04] turret clips: ${clips.map((clip) => `${clip.index}:${clip.name}`).join(', ')}`);
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const envRoot = join(root, 'env');
    await prepareBlenderEnvironment(envRoot);
    await ensureDir(join(root, 'out', 'tank'));
    await ensureDir(join(root, 'work', 'tank', 'tex'));

    // T51: `tank-gun.glb` and the nested turret+gun assembly were removed. A stale GLB left in out/
    // would still be inspected and counted in the texture budget, so prune before the build.
    const removed = await pruneStaleGlbs(root);
    if (removed.length > 0) console.log(`[04] pruned stale GLB(s): ${removed.join(', ')}`);

    const result = runBlender({
        blenderPath: resolveBlender(root),
        scriptPath: join(repoRoot(), 'packages', 'typecrate', 'cinematic', 'tools', 'vehicle-authoring', 'blender', 'tank_build.py'),
        args: [
            join(root, 'work', 'tank', 'materials'),
            join(root, 'out', 'tank'),
            join(root, 'work', 'tank', 'tex'),
            join(root, 'report', 'tank-build.json'),
        ],
        envRoot,
        workingDirectory: root,
        timeoutMs: 30 * 60 * 1000,
        inherit: true,
    });

    if (result.status !== 0) {
        console.error(blenderLogTail(result, 80));
        throw new Error(`tank build failed (Blender exit ${result.status})`);
    }
    console.log(`[04] tank components built in ${result.seconds.toFixed(1)}s`);
    await pinTurretClipOrder(root);
}

await main();
