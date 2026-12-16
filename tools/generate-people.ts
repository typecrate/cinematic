/**
 * Deterministic CLI for the modular Scarlet Knight sources.
 *
 * Run:
 *   yarn vite-node tools/generate-people.ts            # write the four JSON files
 *   yarn vite-node tools/generate-people.ts --check    # fail if checked-in files drift
 *
 * The builders live in `tools/people-model.ts` and are pure/importable; this file
 * only owns the file writes and the drift check. Never run automatically from
 * build/test commands.
 *
 * Output directory: `crates/core/tests/fixtures/models/people/`. T70 moved the
 * checked-in Scarlet Knight sources out of the shipped `models/` tree into the
 * Rust fixture tree (their only consumer is `crates/core/tests/characters.rs` via
 * `include_str!`), so the generator writes and drift-checks there.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCharacterModels, serialize } from './people-model';

function main(): void {
    const check = process.argv.includes('--check');
    const toolDirectory = dirname(fileURLToPath(import.meta.url));
    // `tools/` sits one level under the package root, so the fixture directory is
    // `../crates/core/tests/fixtures/models/people`.
    const peopleDirectory = resolve(toolDirectory, '..', 'crates', 'core', 'tests', 'fixtures', 'models', 'people');
    const sources = createCharacterModels();
    let drift = false;

    if (!check) mkdirSync(peopleDirectory, { recursive: true });

    for (const source of sources) {
        const path = join(peopleDirectory, source.fileName);
        const expected = serialize(source.model);
        if (check) {
            let actual: string | null = null;
            try {
                actual = readFileSync(path, 'utf8');
            } catch {
                actual = null;
            }
            if (actual !== expected) {
                drift = true;
                console.error(`[people] stale or missing: ${path}`);
            }
        } else {
            writeFileSync(path, expected);
            console.log(`[people] wrote ${path}`);
        }
    }

    if (check) {
        if (drift) {
            console.error('[people] checked-in sources are out of date; run `yarn vite-node tools/generate-people.ts`');
            process.exitCode = 1;
        } else {
            console.log(`[people] ${sources.length} sources match the generator`);
        }
    }
}

// The tool is executed directly (`yarn vite-node tools/generate-people.ts [--check]`).
// vite-node keeps the script path out of process.argv (argv[1] is the vite-node
// binary), so there is no reliable main-module check here; run unconditionally.
// Nothing in the build/test toolchain imports this module, which keeps checked-in
// JSON stable unless the generator is invoked deliberately.
main();
