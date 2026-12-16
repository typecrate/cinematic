/**
 * Poly Haven API client (CC0 asset host) for the T38 environment pipeline.
 *
 * Poly Haven publishes every asset under CC0 1.0 and exposes a read-only JSON
 * API that needs no account, token or login:
 *   - `https://api.polyhaven.com/info/{id}`   → authorship, polycount, real-world
 *     dimensions in metres, available LODs, max texture resolution.
 *   - `https://api.polyhaven.com/files/{id}`  → per-resolution download manifests
 *     with md5 + byte size for every file (models are `.gltf` + `include` maps).
 *
 * The manifests are the download authority: `lib/lock.ts` pins the resolved
 * md5/size pairs into `recipe/environment.download.lock.json`, so a rebuild is
 * verified rather than trusted.
 *
 * API responses are cached under `<workspace>/api/` — the cache only avoids
 * repeated HTTP for the same session/run, every downloaded byte is still
 * checksum-verified against the manifest.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDir, readJson, writeJson, sha256Text } from './util';

export const POLYHAVEN_API = 'https://api.polyhaven.com';
export const POLYHAVEN_LICENSE = 'CC0-1.0';
export const POLYHAVEN_CREDIT = 'Poly Haven (https://polyhaven.com) — CC0 1.0 Universal';

export type AssetKind = 'models' | 'textures' | 'hdris';

export type FileEntry = { url: string; size: number; md5: string };

export type PolyHavenInfo = {
    name: string;
    authors: Record<string, string>;
    polycount?: number;
    dimensions?: [number, number, number];
    categories?: string[];
    tags?: string[];
    lods?: boolean;
    max_resolution?: [number, number];
    files_hash?: string;
    date_published?: number;
};

/** One resolved file in a download plan. */
export type PlannedFile = FileEntry & {
    /** Destination path relative to the asset root (keeps glTF include layout). */
    relative: string;
    /** What the file is for, e.g. `model`, `texture:diff`, `hdri`. */
    role: string;
};

export type DownloadPlan = {
    assetId: string;
    kind: AssetKind;
    resolution: string;
    info: PolyHavenInfo;
    files: PlannedFile[];
    bytes: number;
};

/**
 * The API host times out if too many sockets are opened at once (observed:
 * UND_ERR_CONNECT_TIMEOUT with four parallel model plans). API JSON calls are
 * therefore funnelled through a two-slot queue; the heavy asset downloads are
 * separate connections and stay parallel.
 */
let apiActive = 0;
const apiWaiting: Array<() => void> = [];

async function acquireApiSlot(): Promise<void> {
    if (apiActive < 2) {
        apiActive += 1;
        return;
    }
    await new Promise<void>((resolve) => apiWaiting.push(resolve));
    apiActive += 1;
}

function releaseApiSlot(): void {
    apiActive = Math.max(0, apiActive - 1);
    const next = apiWaiting.shift();
    if (next !== undefined) next();
}

async function fetchJson<T>(url: string): Promise<T> {
    // Public asset APIs are flaky under bursty parallel fetches (the first run died
    // with a bare "fetch failed"). Three attempts with a short backoff keep the
    // stage deterministic without hiding a genuine outage: the last cause is
    // surfaced in the thrown message.
    let lastError: unknown = null;
    try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            await acquireApiSlot();
            try {
                const response = await fetch(url, { headers: { 'user-agent': 'noobscript-environment-authoring/1 (+T52)' } });
                if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
                return (await response.json()) as T;
            } catch (error) {
                lastError = error;
                const cause = (error as { cause?: { code?: string; message?: string } }).cause;
                process.stderr.write(`[polyhaven] attempt ${attempt + 1} failed for ${url}: ${String(error)}${cause === undefined ? '' : ` (${cause.code ?? cause.message ?? ''})`}\n`);
                if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
            } finally {
                releaseApiSlot();
            }
        }
    } catch (error) {
        lastError = error;
    }
    throw new Error(`polyhaven fetch failed after 3 attempts: ${String(lastError)}`);
}

/**
 * Cache key includes the URL so a stale entry can never be served for a
 * different asset family (models and textures share name spaces).
 */
function cachePath(cacheRoot: string, url: string): string {
    const slug = url.replace(/^https?:\/\//, '').replace(/[^a-zA-Z0-9]+/g, '-');
    return join(cacheRoot, 'api', `${slug}-${sha256Text(url).slice(0, 12)}.json`);
}

/** Fetch a Poly Haven API JSON document, memoised to `<workspace>/api`. */
export async function apiJson<T>(cacheRoot: string, path: string): Promise<T> {
    const url = `${POLYHAVEN_API}${path}`;
    const cached = cachePath(cacheRoot, url);
    if (existsSync(cached)) return readJson<T>(cached);
    const value = await fetchJson<T>(url);
    ensureDir(join(cacheRoot, 'api'));
    writeJson(cached, value);
    return value;
}

export function assetInfo(cacheRoot: string, id: string): Promise<PolyHavenInfo> {
    return apiJson<PolyHavenInfo>(cacheRoot, `/info/${id}`);
}

type FilesDocument = Record<string, Record<string, Record<string, unknown>>>;

const filesDocuments = new Map<string, Promise<FilesDocument>>();

export function assetFiles(cacheRoot: string, id: string): Promise<FilesDocument> {
    const existing = filesDocuments.get(id);
    if (existing !== undefined) return existing;
    const pending = apiJson<FilesDocument>(cacheRoot, `/files/${id}`);
    filesDocuments.set(id, pending);
    return pending;
}

function fileEntry(value: unknown, what: string): FileEntry {
    const record = value as Record<string, unknown> | undefined;
    if (record === undefined) throw new Error(`${what}: missing manifest entry`);
    const url = record.url;
    const size = record.size;
    const md5 = record.md5;
    if (typeof url !== 'string' || typeof size !== 'number' || typeof md5 !== 'string') throw new Error(`${what}: malformed manifest entry`);
    return { url, size, md5 };
}

/**
 * Plan a model download.
 *
 * Poly Haven ships models as a `.gltf` document plus a `textures/` directory
 * referenced by relative URI; the `include` map of the `gltf` entry lists every
 * sidecar with its own md5. The pipeline preserves those relative paths so the
 * importer resolves textures without a rewrite step.
 */
export async function planModel(cacheRoot: string, id: string, resolution: string): Promise<DownloadPlan> {
    const [info, files] = await Promise.all([assetInfo(cacheRoot, id), assetFiles(cacheRoot, id)]);
    const gltf = files.gltf?.[resolution] as Record<string, unknown> | undefined;
    if (gltf === undefined) throw new Error(`${id}: no gltf at ${resolution}`);
    // Newer Poly Haven entries nest the real manifest one level deeper.
    const manifest = (gltf.gltf as Record<string, unknown> | undefined) ?? gltf;
    const root = fileEntry(manifest, `${id} gltf ${resolution}`);
    const planned: PlannedFile[] = [
        { ...root, relative: `${id}_${resolution}.gltf`, role: 'model' }
    ];
    const include = (manifest.include as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [relative, entry] of Object.entries(include)) {
        planned.push({ ...fileEntry(entry, `${id} include ${relative}`), relative, role: `texture:${relative.split('/').pop() ?? relative}` });
    }
    return {
        assetId: id,
        kind: 'models',
        resolution,
        info,
        files: planned,
        bytes: planned.reduce((total, file) => total + file.size, 0)
    };
}

/**
 * Plan a terrain/texture-set download.
 *
 * Texture sets expose `Diffuse`, `nor_gl`, `arm` (AO/rough/metal packed) and
 * `Displacement` at every resolution; the plan picks exactly the maps the
 * terrain material consumes so the pipeline never mirrors an entire pack.
 */
export async function planTexture(cacheRoot: string, id: string, resolution: string, maps: string[]): Promise<DownloadPlan> {
    const [info, files] = await Promise.all([assetInfo(cacheRoot, id), assetFiles(cacheRoot, id)]);
    const planned: PlannedFile[] = [];
    for (const map of maps) {
        const atResolution = files[map]?.[resolution] as Record<string, unknown> | undefined;
        if (atResolution === undefined) throw new Error(`${id}: no ${map} at ${resolution}`);
        // Prefer JPG (the runtime consumes JPEG/PNG via the glTF image pipeline).
        const jpg = atResolution.jpg as Record<string, unknown> | undefined;
        const entry = fileEntry(jpg ?? atResolution.png, `${id} ${map} ${resolution}`);
        const extension = jpg === undefined ? 'png' : 'jpg';
        planned.push({ ...entry, relative: `${id}_${map}_${resolution}.${extension}`, role: `map:${map}` });
    }
    return {
        assetId: id,
        kind: 'textures',
        resolution,
        info,
        files: planned,
        bytes: planned.reduce((total, file) => total + file.size, 0)
    };
}

/** Plan an HDRI download (Radiance `.hdr`, the source format for IBL prefiltering). */
export async function planHdri(cacheRoot: string, id: string, resolution: string): Promise<DownloadPlan> {
    const [info, files] = await Promise.all([assetInfo(cacheRoot, id), assetFiles(cacheRoot, id)]);
    const atResolution = files.hdri?.[resolution] as Record<string, unknown> | undefined;
    if (atResolution === undefined) throw new Error(`${id}: no hdri at ${resolution}`);
    const hdr = fileEntry(atResolution.hdr, `${id} hdr ${resolution}`);
    return {
        assetId: id,
        kind: 'hdris',
        resolution,
        info,
        files: [{ ...hdr, relative: `${id}_${resolution}.hdr`, role: 'hdri' }],
        bytes: hdr.size
    };
}
