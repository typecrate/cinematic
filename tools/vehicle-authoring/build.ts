/**
 * T65 vehicle authoring entrypoint.
 *
 * The T43/T51 pipeline still runs stage-by-stage (`scripts/00`…`08`). This entrypoint adds the
 * installable-bundle step that was missing: it reads the finished T43 workspace and writes a
 * self-contained promotion bundle under `Temp/<workspace>/bundle`, laid out with the package-relative
 * install paths. It never rebuilds a GLB and never copies anything into the real package tree.
 *
 * Commands (run from the repository root, TypeScript via vite-node):
 *   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/build.ts --bundle
 *   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/build.ts --bundle --workspace Temp/t65 --source-workspace Temp/t43
 *
 * Layout:
 *   assets/library/assets/<component>.json   hidden cinematic.asset/v1 definitions (8)
 *   assets/assemblies/<vehicle>.json         user-facing cinematic.assembly/v1 roots (2)
 *   public/assets/vehicles/<component>.glb   served GLBs (8)
 *   public/assets/vehicles/ATTRIBUTION.md    human attribution/licence document
 *   public/assets/vehicles/provenance.json   machine provenance
 *   promotion-plan.json                      install plan (metadata, not installed)
 *
 * The authoritative schema check is the cinematic-core Rust validator; the plan records the exact
 * command and the expected evidence path (`Temp/t65/reports/core-validation.txt`). This entrypoint
 * performs the TS-side URI/reference/hash audit before writing the plan.
 */

import { resolve } from 'node:path';
import { writePromotionBundle } from './src/bundle';
import { repoRoot } from './src/io';

/** Parsed CLI options: one mode plus optional workspace overrides. */
type Options = {
    bundle: boolean;
    workspace: string;
    sourceWorkspace?: string;
    bundleDirectory?: string;
};

/** Read `--flag value` pairs strictly; unknown flags fail instead of being ignored. */
function parseArguments(argv: string[]): Options {
    const options: Options = { bundle: false, workspace: 'Temp/t65' };
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        if (argument === '--bundle') {
            options.bundle = true;
            continue;
        }
        if (argument === '--help' || argument === '-h') {
            options.bundle = false;
            continue;
        }
        if (argument === '--workspace') {
            options.workspace = argv[index + 1] ?? '';
            index += 1;
            continue;
        }
        if (argument === '--source-workspace') {
            options.sourceWorkspace = argv[index + 1] ?? '';
            index += 1;
            continue;
        }
        if (argument === '--bundle-dir') {
            options.bundleDirectory = argv[index + 1] ?? '';
            index += 1;
            continue;
        }
        throw new Error(`unknown argument: ${argument}`);
    }
    if (options.bundle && options.workspace.length === 0) throw new Error('--workspace requires a path');
    if (options.sourceWorkspace !== undefined && options.sourceWorkspace.length === 0) {
        throw new Error('--source-workspace requires a path');
    }
    if (options.bundleDirectory !== undefined && options.bundleDirectory.length === 0) {
        throw new Error('--bundle-dir requires a path');
    }
    return options;
}

/** Entry point. */
async function main(): Promise<void> {
    const options = parseArguments(process.argv.slice(2));
    if (!options.bundle) {
        console.log('usage: yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/build.ts --bundle [--workspace Temp/t65] [--source-workspace Temp/t43] [--bundle-dir <Temp path>]');
        process.exitCode = 1;
        return;
    }

    const summary = await writePromotionBundle({
        workspace: options.workspace,
        sourceWorkspace: options.sourceWorkspace,
        bundleDirectory: options.bundleDirectory,
    });

    console.log(
        `[t65] ${summary.files} file(s), ${summary.bytes} bytes, ${summary.assets} hidden asset(s), ` +
            `${summary.assemblies} assembly root(s), ${summary.glbs} GLB(s)`,
    );
    console.log(
        `[t65] VRAM gross ${(summary.vramGrossBytes / 1024 / 1024).toFixed(2)} MiB, ` +
            `duplicated ${(summary.vramDuplicatedBytes / 1024 / 1024).toFixed(2)} MiB, ` +
            `unique ${(summary.vramUniqueBytes / 1024 / 1024).toFixed(2)} MiB`,
    );
    console.log(`[t65] bundle: ${resolve(repoRoot(), summary.root)}`);
    console.log(`[t65] plan:   ${resolve(repoRoot(), summary.plan)}`);
}

await main();
