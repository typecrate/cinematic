// Stage 02 — build the car components with Blender.
//
// Runs `blender/car_split.py`, which turns the E30 `.blend` into `car-body.glb` and
// `car-wheel.glb` with authored clips, and writes a structural report that stage 04 turns
// into the `cinematic.assembly/v1` descriptor.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/02-car-build.ts
//
// Outputs (under Temp/t43/):
//   out/car/car-body.glb, out/car/car-wheel.glb
//   work/car/tex/*.png            (bounded, repacked PBR maps)
//   report/car-build.json

import { join } from 'node:path';
import { blenderLogTail, prepareBlenderEnvironment, runBlender } from '../src/blender';
import { defaultOutputRoot, ensureDir, repoRoot, resolveBlender } from '../src/io';

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const envRoot = join(root, 'env');
    await prepareBlenderEnvironment(envRoot);
    await ensureDir(join(root, 'out', 'car'));
    await ensureDir(join(root, 'work', 'car', 'tex'));
    await ensureDir(join(root, 'report'));

    const result = runBlender({
        blenderPath: resolveBlender(root),
        scriptPath: join(repoRoot(), 'packages', 'typecrate', 'cinematic', 'tools', 'vehicle-authoring', 'blender', 'car_split.py'),
        args: [
            join(root, 'work', 'car', 'source', 'BMW E30_Final01', 'E30_Final01.blend'),
            join(root, 'work', 'car', 'source', 'BMW E30_Final01', 'BMW_E30_M3_TEXTURES'),
            join(root, 'out', 'car'),
            join(root, 'work', 'car', 'tex'),
            join(root, 'report', 'car-build.json'),
            // CC0 steel maps that replace the source's Polestar-derived brake textures.
            join(root, 'work', 'tank', 'materials', 'MetalPlates013'),
        ],
        envRoot,
        workingDirectory: root,
        timeoutMs: 30 * 60 * 1000,
        inherit: true,
    });

    if (result.status !== 0) {
        console.error(blenderLogTail(result, 80));
        throw new Error(`car split failed (Blender exit ${result.status})`);
    }
    console.log(`[02] car components built in ${result.seconds.toFixed(1)}s`);
}

await main();
