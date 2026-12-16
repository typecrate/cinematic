// Filesystem + hashing helpers shared by every pipeline stage.
//
// All pipeline artefacts live under `Temp/t43/` (root AGENTS.md scratch policy). The
// `outputRoot` argument is always passed explicitly so a stage cannot accidentally write
// into a tracked directory.

import { createHash } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

/** Resolve a path against the repository root (`packages/typecrate/cinematic/tools/vehicle-authoring/src/io.ts` → repo root). */
export function repoRoot(): string {
    // import.meta.url points at this file inside the cinematic package's tools tree; the repo
    // root is six levels up: src → vehicle-authoring → tools → cinematic → typecrate → packages
    // → <repo root>. T74 moved this tool out of the monorepo-root `tools/` directory.
    return resolve(new URL('../../../../../../', import.meta.url).pathname);
}

/**
 * Default scratch root for this task. T43 superseded T36: outputs go to Temp/t43, and the
 * T36 tree is treated as read-only input (previous builds, portable Blender, extracted copy).
 */
export function defaultOutputRoot(): string {
    return join(repoRoot(), 'Temp', 't43');
}

/**
 * Resolve the portable Blender executable.
 *
 * Preference order: an explicit `VEHICLE_BLENDER` env var, `Temp/t43/blender/blender`, then the
 * T36 install (read-only reuse), so a re-run does not need a 360 MiB download when the tool is
 * already unpacked on this machine.
 */
export function resolveBlender(root: string): string {
    const candidates = [
        process.env.VEHICLE_BLENDER,
        join(root, 'blender', 'blender'),
        join(repoRoot(), 'Temp', 't36', 'blender', 'blender'),
    ].filter((value): value is string => Boolean(value));
    for (const candidate of candidates) {
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {
            // try the next candidate
        }
    }
    throw new Error(
        `Blender not found. Set VEHICLE_BLENDER or unpack the portable build into Temp/t43/blender. Tried: ${candidates.join(', ')}`,
    );
}

/** Read a UTF-8 text file. */
export async function readText(path: string): Promise<string> {
    return readFile(path, 'utf8');
}

/** Read and parse a JSON file. */
export async function readJson<T>(path: string): Promise<T> {
    return JSON.parse(await readFile(path, 'utf8')) as T;
}

/** Write a JSON file with stable formatting (2-space indent + trailing newline). */
export async function writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Write raw bytes, creating parent directories. */
export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
}

/** Ensure a directory exists. */
export async function ensureDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
}

/** Read a file as bytes. */
export async function readBytes(path: string): Promise<Uint8Array> {
    const buffer = await readFile(path);
    // Copy into a fresh Uint8Array so callers can pass the bytes to DataView without
    // tripping over Buffer's pooled backing store offsets.
    return new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

/** SHA-256 of a file, streamed so a 144 MB archive does not need to fit in memory twice. */
export async function sha256File(path: string): Promise<string> {
    const hash = createHash('sha256');
    await new Promise<void>((resolvePromise, reject) => {
        const stream = createReadStream(path);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolvePromise());
    });
    return hash.digest('hex');
}

/** SHA-256 of an in-memory buffer. */
export function sha256Bytes(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

/** File size in bytes, or null when the path does not exist. */
export async function fileSize(path: string): Promise<number | null> {
    try {
        return (await stat(path)).size;
    } catch {
        return null;
    }
}

/** Does a path exist? */
export async function exists(path: string): Promise<boolean> {
    return (await fileSize(path)) !== null;
}

/** Copy a file, creating the destination directory. */
export async function copyTo(from: string, to: string): Promise<void> {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
}

/** Recursively list files with a filter, returned sorted for deterministic reports. */
export async function listFiles(root: string, filter: (path: string) => boolean = () => true): Promise<string[]> {
    const out: string[] = [];
    const walk = async (directory: string): Promise<void> => {
        let entries;
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) await walk(path);
            else if (entry.isFile() && filter(path)) out.push(path);
        }
    };
    await walk(root);
    return out;
}

/** Path relative to the repo root, using forward slashes for portable reports. */
export function relativeToRepo(path: string): string {
    return relative(repoRoot(), path).split('\\').join('/');
}

/** Format a byte count for human-readable reports. */
export function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/** Exit non-zero with a clear message; used to gate pipeline stages. */
export function fail(message: string): never {
    throw new Error(message);
}
