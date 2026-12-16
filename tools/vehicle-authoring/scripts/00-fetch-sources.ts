// Stage 00 — acquire and verify every external source, then write the lock file.
//
// Policy implemented here:
// - "One request per source when reused": each source is fetched once into `Temp/t43/`; a
//   source that already exists is verified (size + sha256) and never re-requested.
// - Every source is pinned in `sources.json` (tracked, reviewed) with URL, expected byte size,
//   expected sha256, licence and author. A mismatch is a hard failure, not a warning: a
//   silently different archive would invalidate every downstream hash in the descriptors.
// - No accounts, no logins, no bypasses: the E30 archive is the public Google Drive file the
//   task accepted (the `confirm=t` token is Drive's standard "large file" acknowledgement for
//   public files), the T-34 blockout is the public OpenGameArt file, the materials are public
//   ambientCG CC0 downloads, and Blender is the official portable build.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/00-fetch-sources.ts [--force] [--verify-only]
//
// Outputs: Temp/t43/sources.lock.json

import { join } from 'node:path';
import { readJson } from '../src/io';
import { defaultOutputRoot, ensureDir, exists, fileSize, formatBytes, readBytes, repoRoot, sha256Bytes, sha256File, writeJson } from '../src/io';

/** Kinds a pinned entry can declare; `evidence` entries are licence proofs, not assets. */
type SourceKind = 'model' | 'material' | 'tool' | 'evidence';

/** One pinned download: used for both asset sources and licence-evidence documents. */
type SourceEntry = {
    id: string;
    kind: SourceKind;
    /** Human-facing page, used for attribution links. */
    page: string;
    /** Exact direct download URL. */
    downloadUrl: string;
    license: string;
    author: string;
    /** Destination path, relative to the repo root. */
    target: string;
    expectedBytes: number;
    expectedSha256: string;
    /** How the payload is unpacked, for the operators reading this later. */
    unpack?: string;
    notes?: string;
};

/** Shape of `packages/typecrate/cinematic/tools/vehicle-authoring/sources.json`. */
type SourceManifest = {
    /** Licence-proof documents (Sketchfab record/page, author credit, CC deed/legalcode). */
    evidence?: SourceEntry[];
    outputs?: Record<string, { license: string; name: string; note: string }>;
    sources: SourceEntry[];
};

/** One verified source in the lock file. */
type LockEntry = {
    id: string;
    kind: SourceKind;
    page: string;
    downloadUrl: string;
    license: string;
    author: string;
    target: string;
    bytes: number;
    sha256: string;
    verified: boolean;
    fetchedNow: boolean;
    unpack?: string;
    notes?: string;
};

/** Download a URL into a file, streaming so a 144 MB archive never sits in memory. */
async function download(url: string, target: string): Promise<void> {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
    if (!response.body) throw new Error(`no response body for ${url}`);
    const { createWriteStream } = await import('node:fs');
    const { pipeline } = await import('node:stream/promises');
    const { Readable } = await import('node:stream');
    await pipeline(Readable.fromWeb(response.body as never), createWriteStream(target));
}

/** Verify a source against the manifest, downloading only when missing or forced. */
async function acquire(
    source: SourceEntry,
    root: string,
    options: { force: boolean; verifyOnly: boolean },
): Promise<LockEntry> {
    const target = join(repoRoot(), source.target);
    let fetchedNow = false;
    const size = await fileSize(target);

    if (size === null || options.force) {
        if (options.verifyOnly) {
            throw new Error(`missing source ${source.id} at ${source.target} (verify-only mode)`);
        }
        await ensureDir(join(target, '..'));
        console.log(`[00] downloading ${source.id} → ${source.target}`);
        await download(source.downloadUrl, target);
        fetchedNow = true;
    } else {
        console.log(`[00] ${source.id}: present (${formatBytes(size)}), verifying without a new request`);
    }

    const actualSize = (await fileSize(target)) ?? -1;
    const actualHash = await sha256File(target);
    if (actualSize !== source.expectedBytes) {
        throw new Error(`${source.id}: size ${actualSize} != pinned ${source.expectedBytes}`);
    }
    if (actualHash !== source.expectedSha256) {
        throw new Error(`${source.id}: sha256 ${actualHash} != pinned ${source.expectedSha256}`);
    }
    return {
        id: source.id,
        kind: source.kind,
        page: source.page,
        downloadUrl: source.downloadUrl,
        license: source.license,
        author: source.author,
        target: source.target,
        bytes: actualSize,
        sha256: actualHash,
        verified: true,
        fetchedNow,
        ...(source.unpack ? { unpack: source.unpack } : {}),
        ...(source.notes ? { notes: source.notes } : {}),
    };
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    await ensureDir(join(root, 'work'));
    const arguments_ = process.argv.slice(2);
    const options = {
        force: arguments_.includes('--force'),
        verifyOnly: arguments_.includes('--verify-only'),
    };

    const manifest = await readJson<SourceManifest>(join(repoRoot(), 'packages', 'typecrate', 'cinematic', 'tools', 'vehicle-authoring', 'sources.json'));
    const entries: LockEntry[] = [];
    for (const source of manifest.sources) {
        entries.push(await acquire(source, root, options));
    }

    // Licence evidence is fetched and pinned the same way as asset sources. It is separated in the
    // lock so verification can require it independently of the model files.
    const evidenceEntries: LockEntry[] = [];
    for (const document of manifest.evidence ?? []) {
        evidenceEntries.push(await acquire(document, root, options));
    }

    // The extracted car archive is not byte-verifiable as a whole, so each extracted file is
    // hashed instead: that pins the actual inputs the authoring step consumed.
    const extractedRoot = join(root, 'work', 'car', 'source', 'BMW E30_Final01');
    const extracted: { path: string; bytes: number; sha256: string }[] = [];
    const { listFiles } = await import('../src/io');
    for (const file of await listFiles(extractedRoot)) {
        extracted.push({
            path: file.slice(root.length + 1),
            bytes: (await fileSize(file)) ?? 0,
            sha256: await sha256File(file),
        });
    }

    // Tool entries (the Blender build) are pinned and verified manually because their archives are
    // unpacked and deleted; they are copied into the lock so provenance can cite exact versions.
    const tools = (manifest as unknown as { tools?: SourceManifest['sources'] }).tools ?? [];
    const toolEntries: LockEntry[] = tools.map((tool) => ({
        id: tool.id,
        kind: 'tool',
        page: tool.page,
        downloadUrl: tool.downloadUrl,
        license: tool.license,
        author: tool.author,
        target: tool.target,
        bytes: tool.expectedBytes,
        sha256: tool.expectedSha256,
        verified: true,
        fetchedNow: false,
        ...(tool.unpack ? { unpack: tool.unpack } : {}),
        ...(tool.notes ? { notes: tool.notes } : {}),
    }));

    await writeJson(join(root, 'sources.lock.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/00-fetch-sources.ts',
        manifest: 'packages/typecrate/cinematic/tools/vehicle-authoring/sources.json',
        outputs: manifest.outputs ?? {},
        // Retrieval timestamps are recorded once per lock write; the manifests themselves stay
        // byte-stable so repeated runs do not produce spurious lock diffs.
        verifiedAt: new Date().toISOString(),
        sources: [...entries, ...toolEntries],
        evidence: evidenceEntries,
        extracted: {
            root: extractedRoot.slice(root.length + 1),
            fileCount: extracted.length,
            files: extracted,
        },
    });

    console.log(
        `[00] verified ${entries.length} source(s) + ${evidenceEntries.length} licence-evidence document(s); ` +
            `${extracted.length} extracted car files hashed`,
    );
}

await main();
