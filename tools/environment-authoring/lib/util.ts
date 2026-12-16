/**
 * Shared filesystem, hashing, download and Blender-process helpers for the
 * tracked environment authoring pipeline (T38 -> T45/T52 rework).
 *
 * Every scratch path this module is allowed to write lives under the repository
 * `Temp/` tree: raw CC0 sources, extracted Blender, `.blend` working files and
 * GLB outputs must never leak into `public/` or the catalog in this task. The
 * only tracked outputs are the pipeline sources themselves plus the JSON
 * recipes/locks they emit (schema files under `packages/typecrate/cinematic/tools/environment-authoring`).
 *
 * Runtime policy: this module is only ever executed through `yarn vite-node`
 * (see root AGENTS.md "Runtime / runner policy"). Blender is the single native
 * binary dependency and is always launched headless with an isolated HOME/XDG/
 * TMPDIR so it cannot touch the operator's global Blender config.
 */

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setDefaultResultOrder } from 'node:dns';
import { get } from 'node:https';

// This host resolves dual-stack (IPv6 first) and Node's happy-eyeballs connect
// sometimes collapses into an `AggregateError` from `internalConnectMultiple`
// while IPv4 works fine (observed against api.polyhaven.com). Prefer IPv4 for the
// whole pipeline: the asset hosts are Cloudflare/AWS anycast either way.
setDefaultResultOrder('ipv4first');

// `packages/typecrate/cinematic/tools/environment-authoring/lib` -> repository root.
// Six levels up: lib -> environment-authoring -> tools -> cinematic -> typecrate ->
// packages -> <repo root> (T74 moved this tool out of the repo-root `tools/`).
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../');
export const TOOL_ROOT = join(REPO_ROOT, 'packages/typecrate/cinematic/tools/environment-authoring');

export type Json = Record<string, unknown>;

export function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

export function ensureDir(path: string): string {
    mkdirSync(path, { recursive: true });
    return path;
}

export function readJson<T = Json>(path: string): T {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** Write JSON with the repository's 4-space indentation and a trailing newline. */
export function writeJson(path: string, value: unknown): void {
    ensureDir(dirname(path));
    writeFileSync(path, `${JSON.stringify(value, null, 4)}\n`);
}

export function sha256File(path: string): string {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Buffer hash — used by the GLB inspector to fingerprint embedded images. */
export function sha256Buffer(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

export function sha256Text(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

export function md5File(path: string): string {
    return createHash('md5').update(readFileSync(path)).digest('hex');
}

export function fileBytes(path: string): number {
    return statSync(path).size;
}

export function mb(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Resolve a CLI path against the repository root. Pinning the base keeps
 * `--workspace Temp/t38` deterministic regardless of the caller's shell cwd.
 */
export function resolveRepoPath(value: string): string {
    return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

/**
 * Safety gate for every byte the pipeline writes. Scratch outputs must stay
 * under the repository `Temp/` directory; the tracked tool tree is writable for
 * schema/recipe files, but nothing else in the repository is.
 */
export function assertWritable(path: string): string {
    const resolved = resolveRepoPath(path);
    const rel = relative(REPO_ROOT, resolved);
    const segments = rel.split(sep);
    const insideTemp = !rel.startsWith(`..${sep}`) && rel !== '..' && segments.includes('Temp');
    const insideTool = rel.startsWith(join('packages', 'typecrate', 'cinematic', 'tools', 'environment-authoring'));
    assert(insideTemp || insideTool, `refusing to write outside Temp/ or packages/typecrate/cinematic/tools/environment-authoring: ${resolved}`);
    return resolved;
}

/** Create the directory tree Blender's isolated environment writes into. */
export function prepareBlenderHome(envRoot: string): Record<string, string> {
    const home = ensureDir(join(envRoot, 'home'));
    const config = ensureDir(join(envRoot, 'config'));
    const cache = ensureDir(join(envRoot, 'cache'));
    const tmp = ensureDir(join(envRoot, 'tmp'));
    return {
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
        XDG_DATA_HOME: ensureDir(join(envRoot, 'share')),
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        // Blender otherwise writes to ~/.config/blender; pin every user resource path.
        BLENDER_USER_RESOURCES: ensureDir(join(envRoot, 'blender-resources')),
        BLENDER_USER_CONFIG: ensureDir(join(envRoot, 'blender-config'))
    };
}

export type RunOptions = {
    cwd?: string;
    env?: Record<string, string>;
    /** Capture stdout/stderr instead of echoing. Defaults to echoing to the log. */
    quiet?: boolean;
    timeoutMs?: number;
};

/** Synchronous process runner with an explicit environment and no shell. */
export function run(command: string, args: string[], options: RunOptions = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(command, args, {
        cwd: options.cwd ?? REPO_ROOT,
        env: { ...process.env, ...options.env },
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        timeout: options.timeoutMs ?? 0
    });
    assert(result.error === undefined || result.status !== null, `${command} failed to start: ${String(result.error)}`);
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export type BlenderRun = { status: number; stdout: string; stderr: string; seconds: number };

/**
 * Run one headless Blender script.
 *
 * `--factory-startup` keeps the operator's add-ons/prefs out of the build, and
 * `--python-exit-code 1` is mandatory: without it a failing Python script still
 * exits 0 and a stale report would be validated as if it were fresh.
 */
export function runBlender(blender: string, script: string, scriptArgs: string[], envRoot: string, options: RunOptions = {}): BlenderRun {
    const started = Date.now();
    const env = prepareBlenderHome(envRoot);
    const result = run(blender, ['--background', '--factory-startup', '--python-exit-code', '1', '--python', script, '--', ...scriptArgs], {
        ...options,
        env: { ...env, ...options.env }
    });
    return { ...result, seconds: Math.round((Date.now() - started) / 100) / 10 };
}

export function round(value: number, decimals = 4): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

/** Deterministic PRNG (mulberry32) so scatter placement is reproducible. */
export function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Run `worker` over `items` with bounded concurrency, preserving input order in
 * the result. The CC0 hosts throttle a single connection to ~1 MB/s, so fetching
 * the independent asset archives in parallel is what keeps a full run practical.
 */
export async function mapPool<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(null).map(async () => {
        for (;;) {
            const index = cursor;
            cursor += 1;
            if (index >= items.length) return;
            results[index] = await worker(items[index], index);
        }
    });
    await Promise.all(runners);
    return results;
}

// --- HTTP download -----------------------------------------------------------

type DownloadExpectation = { bytes?: number; md5?: string; sha256?: string };

function httpGet(url: string, destination: string): Promise<{ bytes: number }> {
    return new Promise((resolvePromise, rejectPromise) => {
        // `family: 4` is mandatory on this network: the asset hosts are dual-stack
        // but IPv6 is unreachable, and Node's autoSelectFamily otherwise fails the
        // request with an AggregateError from `internalConnectMultiple`.
        const request = get(
            url,
            { family: 4, headers: { 'user-agent': 'noobscript-environment-authoring/1 (+T52)', accept: '*/*' }, timeout: 180_000 },
            (response) => {
                const status = response.statusCode ?? 0;
                if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
                    const location = response.headers.location;
                    response.resume();
                    if (location === undefined) {
                        rejectPromise(new Error(`${url}: redirect without location`));
                        return;
                    }
                    httpGet(location, destination).then(resolvePromise, rejectPromise);
                    return;
                }
                if (status !== 200) {
                    response.resume();
                    rejectPromise(new Error(`${url}: HTTP ${status}`));
                    return;
                }
                const stream = createWriteStream(destination);
                let bytes = 0;
                response.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                });
                response.pipe(stream);
                stream.on('finish', () => {
                    stream.close(() => resolvePromise({ bytes }));
                });
                stream.on('error', rejectPromise);
            }
        );
        request.on('timeout', () => request.destroy(new Error(`${url}: timeout`)));
        request.on('error', rejectPromise);
    });
}

/**
 * Download one artifact and verify it against the publisher's checksum.
 *
 * Verification order: size (always cheap) then md5 (Poly Haven ships md5) or
 * sha256 (pinned lock entries). A file that exists and matches is never
 * re-downloaded, so repeated pipeline runs are cheap and offline-safe.
 * Downloads land in `<destination>.part` and are renamed only after the hash
 * matches, so an interrupted run cannot leave a half file that later passes an
 * existence check.
 */
export async function download(url: string, destination: string, expectation: DownloadExpectation = {}): Promise<{ bytes: number; downloaded: boolean; sha256: string; md5: string }> {
    ensureDir(dirname(destination));
    if (existsSync(destination)) {
        const bytes = fileBytes(destination);
        const sizeOk = expectation.bytes === undefined || bytes === expectation.bytes;
        if (sizeOk) {
            const md5 = md5File(destination);
            const md5Ok = expectation.md5 === undefined || md5 === expectation.md5;
            const sha256 = sha256File(destination);
            const shaOk = expectation.sha256 === undefined || sha256 === expectation.sha256;
            if (md5Ok && shaOk) return { bytes, downloaded: false, sha256, md5 };
        }
        // Stale or truncated: a failed verification means the local copy is
        // untrusted, so it is replaced rather than reused.
        rmSync(destination, { force: true });
    }
    const part = `${destination}.part`;
    rmSync(part, { force: true });
    // Two attempts: a long download can die on a transient socket error, and the
    // bytes are checksum-verified afterwards either way.
    let lastError: unknown = null;
    let bytes = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            bytes = (await httpGet(url, part)).bytes;
            lastError = null;
            break;
        } catch (error) {
            lastError = error;
            rmSync(part, { force: true });
            if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 750));
        }
    }
    if (lastError !== null) throw lastError;
    assert(expectation.bytes === undefined || bytes === expectation.bytes, `${url}: got ${bytes} B, expected ${expectation.bytes} B`);
    const md5 = md5File(part);
    assert(expectation.md5 === undefined || md5 === expectation.md5, `${url}: md5 ${md5} != ${expectation.md5}`);
    const sha256 = sha256File(part);
    assert(expectation.sha256 === undefined || sha256 === expectation.sha256, `${url}: sha256 ${sha256} != ${expectation.sha256}`);
    renameSync(part, destination);
    return { bytes, downloaded: true, sha256, md5 };
}

// --- Logging -----------------------------------------------------------------

/** Minimal step logger: `[stage] message (+Xs)` so long runs stay readable. */
export function createLog(prefix: string) {
    const started = Date.now();
    return (message: string, extra?: Record<string, unknown>): void => {
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        const suffix = extra === undefined ? '' : ` ${JSON.stringify(extra)}`;
        process.stdout.write(`[${prefix} +${seconds}s] ${message}${suffix}\n`);
    };
}

/** `--flag`, `--key value`, repeated `--key a --key b` argument parser. */
export function parseArgs(argv: string[]): { flags: Set<string>; values: Map<string, string[]>; positional: string[] } {
    const flags = new Set<string>();
    const values = new Map<string, string[]>();
    const positional: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index];
        if (!token.startsWith('--')) {
            positional.push(token);
            continue;
        }
        const key = token.slice(2);
        const next = argv[index + 1];
        if (next === undefined || next.startsWith('--')) {
            flags.add(key);
            continue;
        }
        const list = values.get(key) ?? [];
        list.push(next);
        values.set(key, list);
        index += 1;
    }
    return { flags, values, positional };
}

export function argValue(args: ReturnType<typeof parseArgs>, key: string, fallback?: string): string | undefined {
    const list = args.values.get(key);
    if (list !== undefined && list.length > 0) return list[list.length - 1];
    return fallback;
}

export function argValues(args: ReturnType<typeof parseArgs>, key: string): string[] {
    return args.values.get(key) ?? [];
}
