/**
 * Build the browser wasm runtime and copy wasm-bindgen glue into public/pkg.
 *
 * Invocation (repo policy forbids raw node on repo code):
 *   yarn vite-node tools/build-wasm.ts
 *   CINEMATIC_BACKEND=webgpu yarn vite-node tools/build-wasm.ts
 *
 * Why cargo metadata instead of a hardcoded path:
 * - In the monorepo, the root `.cargo/config.toml` sets
 *   `target-dir = ".rust/target"` (relative to the monorepo root).
 * - A standalone checkout of this embedded repo has no parent config, so cargo
 *   uses `<package>/target`.
 * `cargo metadata --format-version 1 --no-deps` reports the effective
 * `target_directory` for both layouts, so this script never guesses or writes
 * into a stale target tree.
 *
 * The wasm-bindgen CLI version is part of the ABI: generated JS expects the
 * exact wasm-bindgen crate version used to compile the crate. Cargo.lock is the
 * authority (0.2.130 today); a mismatched CLI is a hard, actionable error
 * instead of a cryptic runtime failure.
 *
 * Output is a generated artifact directory (`public/pkg/`) that is git-ignored,
 * not a library export. `--no-typescript` is deliberate: the TypeScript surface
 * is src/index.ts, and no generated .d.ts may sit next to source exports.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// tools/ -> package root. `git status` from here is the embedded package repo.
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const publicPkgDir = join(packageRoot, 'public', 'pkg');
const tempRoot = join(packageRoot, 'Temp');
const tempToolsDir = join(tempRoot, 'tools');

// cargo/wasm-bindgen may create scratch files. Keep them inside the package per
// repo policy instead of letting the OS temp directory leak out. `Temp/` is
// git-ignored and safe for concurrent local builds only by convention; CI runs
// one build job.
const childEnv = {
    ...process.env,
    TMP: tempRoot,
    TEMP: tempRoot,
    TMPDIR: tempRoot,
    CARGO_TERM_COLOR: process.env.CARGO_TERM_COLOR ?? 'never'
};

interface CommandResult {
    stdout: string;
    stderr: string;
}

function runCommand(command: string, args: string[], inherit = false): CommandResult {
    // `stdio: 'inherit'` for cargo/wasm-bindgen gives live, uncaptured progress
    // and keeps huge build logs out of memory. Only short metadata/version probes
    // are captured.
    const result = spawnSync(command, args, {
        cwd: packageRoot,
        env: childEnv,
        encoding: 'utf8',
        stdio: inherit ? 'inherit' : 'pipe'
    });
    if (result.error) {
        throw new Error(
            `Could not start \`${command}\`: ${result.error.message}\n` +
                `Command: ${command} ${args.join(' ')}`
        );
    }
    if (result.status !== 0) {
        throw new Error(
            `Command failed with exit code ${result.status ?? 'unknown'}: ${command} ${args.join(' ')}\n` +
                (result.stderr ? result.stderr.trim() : '')
        );
    }
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function ensureScratchDirs(): void {
    mkdirSync(tempToolsDir, { recursive: true });
    mkdirSync(publicPkgDir, { recursive: true });
}

function effectiveTargetDirectory(): string {
    // No --locked here: metadata only resolves local workspace layout and crates
    // metadata; `cargo build` below is the locked, reproducible compile step.
    const output = execFileSync(
        'cargo',
        ['metadata', '--format-version', '1', '--no-deps'],
        { cwd: packageRoot, env: childEnv, encoding: 'utf8' }
    );
    let metadata: unknown;
    try {
        metadata = JSON.parse(output);
    } catch {
        throw new Error(
            'cargo metadata did not return JSON. Run `cargo metadata --format-version 1 --no-deps` manually for details.'
        );
    }
    const targetDirectory = (metadata as { target_directory?: unknown }).target_directory;
    if (typeof targetDirectory !== 'string' || targetDirectory.length === 0) {
        throw new Error('cargo metadata did not report target_directory');
    }
    return targetDirectory;
}

function lockedWasmBindgenVersion(): string {
    const lockPath = join(packageRoot, 'Cargo.lock');
    if (!existsSync(lockPath)) {
        throw new Error('Cargo.lock is missing; this package requires --locked builds.');
    }
    const lock = readFileSync(lockPath, 'utf8');
    // Cargo.lock may contain many [[package]] blocks. Match the crate by its
    // exact `name = "wasm-bindgen"` line, then read the version from that block.
    const blocks = lock.split('[[package]]').slice(1);
    const matches = blocks.filter((block) => /(?:^|\n)name = "wasm-bindgen"\r?\n/.test(block));
    if (matches.length !== 1) {
        throw new Error(
            `Expected exactly one wasm-bindgen package in Cargo.lock, found ${matches.length}.`
        );
    }
    const version = /(?:^|\n)version = "([^"]+)"\r?\n/.exec(matches[0]);
    if (!version?.[1]) {
        throw new Error('Could not read wasm-bindgen version from Cargo.lock.');
    }
    return version[1];
}

function installedWasmBindgenVersion(expected: string): string {
    let output: CommandResult;
    try {
        output = runCommand('wasm-bindgen', ['--version']);
    } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(
            `wasm-bindgen CLI is required to emit browser glue (${detail}).\n` +
                `Install the version pinned in Cargo.lock:\n` +
                `  cargo install --locked wasm-bindgen-cli --version ${expected}`
        );
    }
    // `wasm-bindgen 0.2.130` (some wrappers print `wasm-bindgen-cli 0.2.130`).
    const parsed = /wasm-bindgen(?:-cli)?\s+([0-9]+\.[0-9]+\.[0-9]+)/i.exec(output.stdout);
    const version = parsed?.[1];
    if (!version) {
        throw new Error(`Could not parse \`wasm-bindgen --version\` output: ${output.stdout.trim()}`);
    }
    if (version !== expected) {
        throw new Error(
            `wasm-bindgen CLI version mismatch: installed ${version}, Cargo.lock pins ${expected}.\n` +
                `Install the matching CLI before building:\n` +
                `  cargo install --locked wasm-bindgen-cli --version ${expected} --force`
        );
    }
    return version;
}

function cleanGeneratedGlue(): void {
    // public/pkg is generated-only; preserve the committed .gitkeep placeholder
    // so an empty directory survives checkout. Removing stale glue first makes
    // the post-build artifact check meaningful.
    for (const entry of readdirSync(publicPkgDir)) {
        if (entry === '.gitkeep') continue;
        rmSync(join(publicPkgDir, entry), { recursive: true, force: true });
    }
}

function backendFeatures(): string[] {
    const requested = (process.env.CINEMATIC_BACKEND ?? '').trim().toLowerCase();
    if (requested === '' || requested === 'webgl2' || requested === 'webgl') return [];
    if (requested === 'webgpu') return ['--features', 'webgpu'];
    throw new Error(
        `Unsupported CINEMATIC_BACKEND="${process.env.CINEMATIC_BACKEND}". Use "webgl2" (default) or "webgpu".`
    );
}

function artifactPath(fileName: string): string {
    const path = join(publicPkgDir, fileName);
    if (!existsSync(path)) {
        throw new Error(`wasm-bindgen did not emit ${path}`);
    }
    const bytes = statSync(path).size;
    if (bytes === 0) {
        throw new Error(`wasm-bindgen emitted an empty artifact: ${path}`);
    }
    return `${fileName} (${bytes.toLocaleString('en-US')} bytes)`;
}

function main(): void {
    ensureScratchDirs();
    const expectedBindgen = lockedWasmBindgenVersion();
    const bindgenVersion = installedWasmBindgenVersion(expectedBindgen);
    const targetDirectory = effectiveTargetDirectory();
    const features = backendFeatures();

    console.log(`[cinematic] package: ${packageRoot}`);
    console.log(`[cinematic] cargo target: ${targetDirectory}`);
    console.log(`[cinematic] wasm-bindgen: ${bindgenVersion} (matches Cargo.lock)`);
    console.log(
        `[cinematic] backend: ${features.length === 0 ? 'WebGL2 (Bevy default)' : 'WebGPU (optional feature)'}`
    );

    // Exactly the locked release build agreed with the Rust workspace. Do not add
    // RUSTFLAGS here: the checked-in cargo config owns wasm SIMD/feature flags.
    const cargoArgs = [
        'build',
        '--release',
        '--locked',
        '--target',
        'wasm32-unknown-unknown',
        '-p',
        'cinematic-wasm',
        ...features
    ];
    console.log(`[cinematic] cargo ${cargoArgs.join(' ')}`);
    runCommand('cargo', cargoArgs, true);

    const releaseDir = join(targetDirectory, 'wasm32-unknown-unknown', 'release');
    const releaseWasm = join(releaseDir, 'cinematic_engine.wasm');
    if (!existsSync(releaseWasm)) {
        const wasmFiles = existsSync(releaseDir)
            ? readdirSync(releaseDir).filter((entry) => entry.endsWith('.wasm'))
            : [];
        throw new Error(
            `Expected release artifact ${releaseWasm} was not produced.\n` +
                (wasmFiles.length > 0
                    ? `Found other wasm files: ${wasmFiles.join(', ')}. Check crates/wasm [lib].name = "cinematic_engine".`
                    : 'No .wasm files were found in the release directory; check the cargo build output above.')
        );
    }
    console.log(`[cinematic] compiled ${releaseWasm}`);

    cleanGeneratedGlue();
    const bindgenArgs = [
        '--target',
        'web',
        '--no-typescript',
        '--out-dir',
        publicPkgDir,
        '--out-name',
        'cinematic_engine',
        releaseWasm
    ];
    console.log(`[cinematic] wasm-bindgen ${bindgenArgs.join(' ')}`);
    runCommand('wasm-bindgen', bindgenArgs, true);

    const artifacts = [
        artifactPath('cinematic_engine.js'),
        artifactPath('cinematic_engine_bg.wasm')
    ];
    const generatedTypes = readdirSync(publicPkgDir).filter((entry) => entry.endsWith('.d.ts'));
    if (generatedTypes.length > 0) {
        throw new Error(
            `--no-typescript was requested but generated declarations exist: ${generatedTypes.join(', ')}`
        );
    }
    console.log('[cinematic] emitted:');
    for (const artifact of artifacts) console.log(`  ${publicPkgDir}/${artifact}`);
    console.log('[cinematic] wasm runtime ready for `yarn build:dashboard` / `yarn preview`.');
}

try {
    main();
} catch (cause) {
    console.error(`[cinematic] build:wasm failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
}
