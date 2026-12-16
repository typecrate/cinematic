// Stage 06 — render evidence images from the assembly descriptors.
//
// Renders with Blender/Cycles on CPU (no GPU/display in this environment). Hero shots assemble
// the vehicle from its component GLBs — each file is imported exactly once and instanced per
// descriptor transform — so the images prove the modular contract, not a pre-merged scene.
// Clip strips pose one component through several frames of an authored clip.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/06-render.ts [--hero] [--clips] [--only car|tank]
//
// Outputs: Temp/t43/render/<vehicle>/<shot>.png + render-report.json

import { join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { blenderLogTail, prepareBlenderEnvironment, runBlender } from '../src/blender';
import { defaultOutputRoot, ensureDir, exists, listFiles, repoRoot, resolveBlender } from '../src/io';

/** Render targets: flattened render-plan path (written by stage 05), plus output directory name. */
const TARGETS = [
    { id: 'car', plan: 'out/assemblies/render-plan-car.json', output: 'render/car' },
    { id: 'tank', plan: 'out/assemblies/render-plan-tank.json', output: 'render/tank' },
];

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const arguments_ = process.argv.slice(2);
    const mode = arguments_.includes('--hero') ? 'hero' : arguments_.includes('--clips') ? 'clips' : 'all';
    const only = arguments_.includes('--only') ? arguments_[arguments_.indexOf('--only') + 1] : null;
    const envRoot = join(root, 'env');
    await prepareBlenderEnvironment(envRoot);

    for (const target of TARGETS) {
        if (only && target.id !== only) continue;
        const descriptorPath = join(root, target.plan);
        if (!(await exists(descriptorPath))) {
            console.log(`[06] ${target.id}: no render plan at ${target.plan}, skipping`);
            continue;
        }
        const output = join(root, target.output);
        await ensureDir(output);
        // T51: clear the previous render batch first. The renderer only writes names, so an image from a
        // superseded component (e.g. the removed `tank-gun-pitch-*` strip) would otherwise survive in the
        // evidence directory and misrepresent what the current pipeline ships.
        for (const stale of await listFiles(output, (path) => path.endsWith('.png') || path.endsWith('render-report.json'))) {
            await unlink(stale);
        }
        // Clip strips are evidence of motion, not hero frames: a smaller buffer and fewer samples
        // keep the batch inside a few minutes without hiding any geometry or shading defect.
        const [width, height, samples] = mode === 'clips' ? ['960', '540', '32'] : ['1280', '720', '48'];
        const result = runBlender({
            blenderPath: resolveBlender(root),
            scriptPath: join(repoRoot(), 'packages', 'typecrate', 'cinematic', 'tools', 'vehicle-authoring', 'blender', 'render_assembly.py'),
            args: [descriptorPath, output, repoRoot(), mode, width, height, samples],
            envRoot,
            workingDirectory: root,
            timeoutMs: 60 * 60 * 1000,
        });
        if (result.status !== 0) {
            console.error(blenderLogTail(result, 60));
            throw new Error(`render failed for ${target.id} (Blender exit ${result.status})`);
        }
        console.log(`[06] ${target.id}: rendered in ${result.seconds.toFixed(1)}s → ${target.output}`);
    }
}

await main();
