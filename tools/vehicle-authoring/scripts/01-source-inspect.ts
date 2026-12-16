// Stage 01 — inspect the source `.blend` files with Blender.
//
// Purpose: turn an opaque source scene into a JSON structure dump (objects, transforms,
// geometry counts, material node graphs, image paths, any pre-existing animation) so the
// split/build steps can make decisions from data.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/01-source-inspect.ts [--car] [--tank]
//
// Outputs (under Temp/t43/report/):
//   car-source.json, tank-source.json

import { join } from 'node:path';
import { runBlender, prepareBlenderEnvironment, blenderLogTail } from '../src/blender';
import { defaultOutputRoot, ensureDir, repoRoot, writeJson, resolveBlender } from '../src/io';

/** Sources to inspect, keyed by the report name. */
const SOURCES: Record<string, { blend: string; report: string }> = {
    car: { blend: 'work/car/source/BMW E30_Final01/E30_Final01.blend', report: 'report/car-source.json' },
    tank: { blend: 'work/tank/rudy.blend', report: 'report/tank-source.json' },
};

/** Run one inspection. */
async function inspect(root: string, key: string, entry: { blend: string; report: string }): Promise<void> {
    const blenderPath = resolveBlender(root);
    // Authoring scripts live in the tracked tools directory, never in Temp.
    const scriptPath = join(repoRoot(), 'packages', 'typecrate', 'cinematic', 'tools', 'vehicle-authoring', 'blender', 'inspect_source.py');
    const envRoot = join(root, 'env');
    await prepareBlenderEnvironment(envRoot);
    await ensureDir(join(root, 'report'));

    const result = runBlender({
        blenderPath,
        scriptPath,
        args: [join(root, entry.blend), join(root, entry.report)],
        envRoot,
        workingDirectory: root,
        timeoutMs: 10 * 60 * 1000,
    });
    // Blender's exit code and the presence of the JSON report are both required: a script
    // that silently skipped work would otherwise look successful.
    if (result.status !== 0) {
        console.error(blenderLogTail(result, 60));
        throw new Error(`Blender inspection failed for ${key} (exit ${result.status})`);
    }
    console.log(`[01] ${key}: inspected in ${result.seconds.toFixed(1)}s → ${entry.report}`);
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const requested = process.argv.slice(2);
    const keys = Object.keys(SOURCES).filter((key) => requested.length === 0 || requested.includes(`--${key}`));
    if (keys.length === 0) throw new Error(`no matching source in ${JSON.stringify(requested)}`);

    for (const key of keys) {
        await inspect(root, key, SOURCES[key]);
    }

    // Summary file so the next stage (and the final report) can reference one stable path.
    await writeJson(join(root, 'report', 'source-inspection-index.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/01-source-inspect.ts',
        sources: keys.map((key) => ({ id: key, report: SOURCES[key].report, blend: SOURCES[key].blend })),
    });
}

await main();
