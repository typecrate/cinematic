/**
 * Shared filesystem, hashing and process helpers for the tracked character
 * authoring pipeline. This module deliberately keeps all scratch paths inside
 * the repository `Temp/` tree: the tracked pipeline must never touch user-global
 * Blender config/cache or the OS temporary directory.
 */

import { createHash } from 'node:crypto';
import {
    copyFileSync,
    createReadStream,
    existsSync,
    linkSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';

// `tools/character-authoring/lib` -> this package's repository root. The
// cinematic package is a standalone Git repo (nested in the monorepo at
// packages/typecrate/cinematic), so tracked tools, recipes and public assets all
// resolve package-relative and raw sources/outputs stay under its Temp/. Keeping
// this resolution inside the tracked code means the pipeline works from any
// working directory, but the canonical command is run at the package root.
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const TOOL_ROOT = join(REPO_ROOT, 'tools/character-authoring');

export type JsonRecord = Record<string, unknown>;

export function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

export function ensureDir(path: string): string {
    mkdirSync(path, { recursive: true });
    return path;
}

export function pathFromRepo(...parts: string[]): string {
    return join(REPO_ROOT, ...parts);
}

/**
 * Resolve a CLI path against the package root, not against the caller's shell
 * cwd. The build script is normally launched from the cinematic package root,
 * but pinning the base makes `--workspace Temp/t26` deterministic from any
 * working directory.
 */
export function resolveRepoPath(value: string): string {
    return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

/**
 * Safety gate for every byte the base pipeline writes. Scratch outputs must stay
 * under this package's `Temp/` directory; refusing anything else prevents an
 * accidental catalog/public write while the armour pipeline is still in
 * progress. A cache symlink under Temp/ is accepted because the CLI path itself
 * remains package-relative (the link target is an operator concern).
 */
export function assertInsideTemp(path: string): string {
    const resolved = resolveRepoPath(path);
    const relativeToRepo = relative(REPO_ROOT, resolved);
    const segments = relativeToRepo.split(sep);
    assert(!relativeToRepo.startsWith(`..${sep}`) && relativeToRepo !== '..', `path escapes the repository: ${resolved}`);
    assert(segments.includes('Temp'), `refusing to write outside a Temp/ directory: ${resolved}`);
    return resolved;
}

export function readJson<T = JsonRecord>(path: string): T {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJson(path: string, value: unknown): void {
    ensureDir(dirname(path));
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function fileBytes(path: string): number {
    return statSync(path).size;
}

export function sha256File(path: string): string {
    const hash = createHash('sha256');
    const descriptor = readFileSync(path);
    hash.update(descriptor);
    return hash.digest('hex');
}

export function sha256Buffer(value: Buffer | Uint8Array): string {
    return createHash('sha256').update(value).digest('hex');
}

export function sha256Text(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function fileRecord(path: string): { path: string; bytes: number; sha256: string } {
    return { path, bytes: fileBytes(path), sha256: sha256File(path) };
}

// All provenance/report paths are package-relative so tracked evidence never
// leaks a developer's absolute checkout location.
export function relativeToRepo(path: string): string {
    return relative(REPO_ROOT, path).split(sep).join('/');
}

/**
 * Hard-link a verified seed into the pipeline cache. Hard links keep the 700 MB
 * T21 toolchain/pack downloads single-instance on the same filesystem; a copy is
 * the fallback for cross-device caches and an existing destination is reused.
 */
export function linkOrCopy(source: string, destination: string): 'linked' | 'copied' | 'existing' {
    if (existsSync(destination)) return 'existing';
    ensureDir(dirname(destination));
    try {
        linkSync(source, destination);
        return 'linked';
    } catch {
        copyFileSync(source, destination);
        return 'copied';
    }
}

export type CommandResult = {
    command: string;
    args: string[];
    status: number;
    stdout: string;
    stderr: string;
    logPath: string;
};

/**
 * Run a native tool (Blender, tar, unzip) or a sanctioned runner (`yarn vite`,
 * `yarn vite-node`) with streamed logs under Temp/logs. A failing command throws
 * with a short tail so the build report stays actionable rather than dumping a
 * full Blender transcript into the terminal.
 */
export function runCommand(
    command: string,
    args: string[],
    options: {
        cwd?: string;
        env?: NodeJS.ProcessEnv;
        logPath: string;
        allowFailure?: boolean;
        timeoutMs?: number;
    }
): CommandResult {
    ensureDir(dirname(options.logPath));
    const spawnOptions: SpawnSyncOptionsWithStringEncoding = {
        cwd: options.cwd ?? REPO_ROOT,
        env: options.env ?? process.env,
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 0,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']
    };
    const result = spawnSync(command, args, spawnOptions);
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? result.error?.message ?? '';
    writeFileSync(options.logPath, `COMMAND ${command} ${args.join(' ')}\n\nSTDOUT\n${stdout}\nSTDERR\n${stderr}\n`);
    const status = result.status ?? 1;
    if (status !== 0 && !options.allowFailure) {
        const tail = `${stdout}\n${stderr}`.trim().split('\n').slice(-24).join('\n');
        throw new Error(`command failed (${status}): ${command} ${args.join(' ')}\n${tail}\nlog: ${relativeToRepo(options.logPath)}`);
    }
    return { command, args, status, stdout, stderr, logPath: options.logPath };
}

/**
 * Isolated Blender environment. Setting every relevant XDG/HOME/TMP variable per
 * process prevents Blender or the glTF exporter from reading/writing the user's
 * global config, cache or temp directory. This is the T21 incident workaround
 * promoted into tracked source.
 */
export function blenderEnvironment(workspace: string): NodeJS.ProcessEnv {
    const home = ensureDir(join(workspace, 'home'));
    const tmp = ensureDir(join(workspace, 'tmp'));
    const config = ensureDir(join(home, '.config'));
    const cache = ensureDir(join(home, '.cache'));
    const data = ensureDir(join(home, '.local', 'share'));
    return {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: data,
        BLENDER_USER_RESOURCES: ensureDir(join(workspace, 'blender-resources')),
        PYTHONNOUSERSITE: '1',
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp
    };
}

export function removeIfPresent(path: string): void {
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}

/**
 * Mirror a verified extraction into Blender's isolated user-data tree using hard
 * links. The MakeHuman system pack is 298 MB and 517 files; linking keeps it
 * single-instance while making MPFB's LocationService see a normal data folder.
 */
export function mirrorTree(source: string, destination: string): { files: number; linked: number; copied: number; existing: number } {
    const counts = { files: 0, linked: 0, copied: 0, existing: 0 };
    for (const sourceFile of listFiles(source)) {
        const target = join(destination, relative(source, sourceFile));
        const mode = linkOrCopy(sourceFile, target);
        counts.files += 1;
        counts[mode] += 1;
    }
    return counts;
}

export function listFiles(directory: string): string[] {
    if (!existsSync(directory)) return [];
    const out: string[] = [];
    const walk = (current: string): void => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else out.push(full);
        }
    };
    walk(directory);
    return out.sort();
}

/**
 * Assert every host referenced by the download lock is on the approved list.
 * The brief allows exactly Blender/MPFB/MakeHuman/ambientCG/Poly Haven, so this
 * check turns an accidental extra asset family into a hard failure.
 */
export function assertApprovedHosts(artifacts: Array<{ id: string; url: string }>, approvedHosts: string[]): void {
    // The authoring tools deliberately avoid a runtime dependency on the
    // monorepo-only @presource packages: this package is checked out standalone,
    // and its tools/tsconfig imports every imported .ts source (so an undeclared
    // workspace dependency would also make `yarn typecheck` fail here).
    for (const [index, artifact] of artifacts.entries()) {
        const host = new URL(artifact.url).host;
        assert(
            approvedHosts.includes(host),
            `artifact ${artifact.id} (${index}) uses unapproved host ${host}; approved: ${approvedHosts.join(', ')}`
        );
    }
}

export function fileStem(path: string): string {
    return basename(path).replace(/\.[^.]+$/, '');
}

export function readText(path: string): string {
    return readFileSync(path, 'utf8');
}

export function streamHash(path: string): Promise<string> {
    return new Promise((resolvePromise, reject) => {
        const hash = createHash('sha256');
        createReadStream(path)
            .on('data', (chunk) => hash.update(chunk))
            .on('error', reject)
            .on('end', () => resolvePromise(hash.digest('hex')));
    });
}
