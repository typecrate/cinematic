/**
 * Shared filesystem/process helpers for the T37 animal authoring pipeline.
 *
 * Every tracked output path is resolved against this repository root, while all
 * scratch work (sources, optimized GLBs, renders, Blender download, reports,
 * provenance captures) is forced under the root `Temp/` tree. Raw sources are
 * never promoted by this tool: T37 stops before catalog/public integration.
 *
 * Runner policy (root AGENTS.md): TypeScript runs through `yarn vite-node`; the
 * only raw binary executed here is the isolated Blender build downloaded into
 * `Temp/t37/blender`, which is native authoring tooling, not repo code.
 */

import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { arrayEach, isString, objectEach } from '@presource/core';

// `packages/typecrate/cinematic/tools/animal-authoring/lib` -> repository root.
// Six levels up: lib -> animal-authoring -> tools -> cinematic -> typecrate ->
// packages -> <repo root> (T74 moved this tool out of the repo-root `tools/`).
// Kept inside the module so the pipeline is independent of the shell cwd; the
// canonical command is run from the repository root.
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../');
export const TOOL_ROOT = join(REPO_ROOT, 'packages/typecrate/cinematic/tools/animal-authoring');
export const RECIPE_PATH = join(TOOL_ROOT, 'recipe/animals.recipe.json');
export const LOCK_PATH = join(TOOL_ROOT, 'recipe/animals.lock.json');

// Blender is not a repo dependency: the pipeline pins one LTS build, downloads
// it into the workspace, and verifies the archive hash before extraction.
// Updating the version means updating all three constants together.
export const BLENDER_VERSION = '4.5.9';
export const BLENDER_URL = `https://download.blender.org/release/Blender4.5/blender-${BLENDER_VERSION}-linux-x64.tar.xz`;
export const BLENDER_SHA256 = 'dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d';

export type JsonRecord = Record<string, unknown>;

export function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

export function ensureDir(path: string): string {
    mkdirSync(path, { recursive: true });
    return path;
}

export function resolveRepoPath(value: string): string {
    return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

/** Path shown in reports/provenance: repo-relative with forward slashes. */
export function relativeToRepo(path: string): string {
    return relative(REPO_ROOT, path).split(sep).join('/');
}

/**
 * Safety gate for every write. A workspace path must live under a `Temp/` path
 * segment so the pipeline can never overwrite runtime, catalog or public assets.
 */
export function assertInsideTemp(path: string): string {
    const resolved = resolveRepoPath(path);
    const relativePath = relative(REPO_ROOT, resolved);
    const segments = relativePath.split(sep);
    assert(!relativePath.startsWith(`..${sep}`) && relativePath !== '..', `path escapes the repository: ${resolved}`);
    assert(segments.includes('Temp'), `refusing to write outside Temp/: ${resolved}`);
    return resolved;
}

export function readJson<T = JsonRecord>(path: string): T {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJson(path: string, value: unknown): void {
    ensureDir(dirname(path));
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeText(path: string, value: string): void {
    ensureDir(dirname(path));
    writeFileSync(path, value);
}

export function sha256File(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function sha256Buffer(value: Buffer | Uint8Array): string {
    return createHash('sha256').update(value).digest('hex');
}

export function fileSize(path: string): number {
    return statSync(path).size;
}

/** Provenance record for one tracked byte artifact. */
export function fileRecord(path: string): { path: string; bytes: number; sha256: string } {
    return { path: relativeToRepo(path), bytes: fileSize(path), sha256: sha256File(path) };
}

export type CommandResult = { status: number; stdout: string; stderr: string; command: string };

/**
 * Synchronous command runner for Blender/curl. The caller decides whether a
 * non-zero status is fatal; the command line is echoed in the error so a failed
 * authoring run is reproducible from the log.
 */
export function runCommand(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): CommandResult {
    const spawnOptions: SpawnSyncOptionsWithStringEncoding = {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env ?? process.env,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024
    };
    const result = spawnSync(command, args, spawnOptions);
    const record = {
        status: result.status ?? -1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        command: [command, ...args].join(' ')
    };
    return record;
}

export function runChecked(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): CommandResult {
    const result = runCommand(command, args, options);
    assert(result.status === 0, `command failed (${result.status}): ${result.command}\n${result.stderr.slice(-4000)}`);
    return result;
}

/**
 * Isolated Blender environment. HOME/XDG/TMPDIR are redirected under the
 * workspace so Blender never writes user-global config, caches or temp files;
 * the extracted build itself also lives under Temp.
 */
export function blenderEnvironment(workspace: string): NodeJS.ProcessEnv {
    const home = ensureDir(join(workspace, 'blender/home'));
    const temp = ensureDir(join(workspace, 'tmp'));
    return {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_DATA_HOME: join(home, '.local/share'),
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
        // Imported helper modules must not leave __pycache__ inside the tracked
        // tool directory; Blender's Python would otherwise write it on every run.
        PYTHONDONTWRITEBYTECODE: '1'
    };
}

export function blenderBinary(workspace: string): string {
    return join(workspace, `blender/blender-${BLENDER_VERSION}-linux-x64/blender`);
}

export type BlenderOptions = { workspace: string; logDir: string; label: string; timeoutMs?: number };

/**
 * Run one Blender Python script headlessly and capture its log under
 * `Temp/t37/reports/logs/`. Args after `--` are the script's own argv.
 */
export function runBlender(binary: string, script: string, args: string[], options: BlenderOptions): CommandResult {
    const started = Date.now();
    const result = runCommand(binary, ['--background', '--factory-startup', '--python', script, '--', ...args], {
        env: blenderEnvironment(options.workspace)
    });
    const logPath = join(options.logDir, `${options.label}.log`);
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    const banner = `# ${options.label} (${elapsed}s, exit ${result.status})\n# ${result.command}\n`;
    writeText(logPath, `${banner}${result.stdout}\n${result.stderr}`);
    assert(result.status === 0, `Blender failed for ${options.label}; see ${relativeToRepo(logPath)}\n${result.stderr.slice(-6000)}`);
    return result;
}

/** CLI flag lookup: `--workspace Temp/t37` (a flag without value returns true). */
export function argValue(args: string[], name: string, fallback?: string): string | undefined {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) return fallback;
    return next;
}

export function argFlags(args: string[]): Set<string> {
    const flags = new Set<string>();
    arrayEach(args, ({ value }) => {
        if (isString(value) && value.startsWith('--')) flags.add(value);
    });
    return flags;
}

/** Deterministic JSON for hashing/equality checks, independent of key order. */
export function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        const entries: string[] = [];
        objectEach(value as JsonRecord, ({ key, value: nested }) => {
            entries.push(`${JSON.stringify(key)}:${stableJson(nested)}`);
        });
        return `{${entries.sort().join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/** Relative path from an output directory, with forward slashes for manifests. */
export function relativePath(from: string, to: string): string {
    return relative(from, to).split(sep).join('/');
}

export function fileName(path: string): string {
    return basename(path);
}

export function fileExists(path: string): boolean {
    return existsSync(path);
}
