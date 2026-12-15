/**
 * Verified cache + toolchain management.
 *
 * Every download, seed reuse and extraction is size/SHA-checked. If a cached
 * file is corrupt the pipeline fails instead of silently rebuilding from
 * tampered input. Extraction follows the T21 layout so existing scratch caches
 * can be reused without a second 700 MB download.
 */

import { createWriteStream, existsSync, writeFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { assert, ensureDir, fileBytes, linkOrCopy, mirrorTree, readText, relativeToRepo, removeIfPresent, resolveRepoPath, runCommand, sha256Buffer, sha256File } from './util';
import type { DownloadLock, LockArtifact } from './config';
import { artifactPath, extractionPath } from './config';

export type ArtifactEvidence = {
    id: string;
    kind: LockArtifact['kind'];
    url: string;
    bytes: number;
    sha256: string;
    publishedMd5: string | null;
    license: string;
    provenance: string;
    localPath: string;
    localBytes: number;
    localSha256: string;
    verified: boolean;
    resolution: 'cache' | 'seed' | 'downloaded' | 'zip-member' | 'missing';
    seed?: string;
    http?: { status: number; etag: string | null; lastModified: string | null };
};

export type CacheReport = {
    cacheRoot: string;
    mode: 'check' | 'build';
    artifacts: ArtifactEvidence[];
    extractions: Array<{ artifact: string; path: string; reused: boolean }>;
    missing: string[];
};

export type ToolchainReport = {
    blender: { path: string; version: string; archiveSha256: string };
    extensionRoot: string;
    extensionInstalled: boolean;
    extensionVersion: string | null;
    mpfbDataRoot: string;
    mpfbDataFiles: number;
    mpfbDataLinkMode: 'existing' | 'linked' | 'copied' | 'mixed';
};

function verify(artifact: LockArtifact, path: string): ArtifactEvidence {
    const bytes = fileBytes(path);
    const digest = sha256File(path);
    assert(bytes === artifact.bytes, `${artifact.id}: byte count ${bytes} != pinned ${artifact.bytes} (${path})`);
    assert(digest === artifact.sha256, `${artifact.id}: sha256 ${digest} != pinned ${artifact.sha256} (${path})`);
    return {
        id: artifact.id,
        kind: artifact.kind,
        url: artifact.url,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
        publishedMd5: artifact.publishedMd5 ?? null,
        license: artifact.license,
        provenance: artifact.provenance,
        localPath: path,
        localBytes: bytes,
        localSha256: digest,
        verified: true,
        resolution: 'cache'
    };
}

/**
 * Download with a streaming body so the 377 MB Blender archive never has to be
 * materialized as a single Node Buffer. The `.part` suffix guarantees a partial
 * transfer can never be mistaken for a verified cache entry.
 */
async function downloadArtifact(artifact: LockArtifact, destination: string): Promise<ArtifactEvidence> {
    ensureDir(join(destination, '..'));
    const partial = `${destination}.part`;
    await rm(partial, { force: true });
    const response = await fetch(artifact.url, {
        redirect: 'follow',
        headers: { 'user-agent': 'typecrate-character-authoring/1 (+https://github.com/typecrate)' }
    });
    assert(response.ok, `${artifact.id}: HTTP ${response.status} ${response.statusText}`);
    assert(response.body !== null, `${artifact.id}: empty response body`);
    await pipeline(Readable.fromWeb(response.body as never), createWriteStream(partial));
    const bytes = fileBytes(partial);
    const digest = sha256File(partial);
    if (bytes !== artifact.bytes || digest !== artifact.sha256) {
        await rm(partial, { force: true });
        throw new Error(`${artifact.id}: downloaded file failed verification (${bytes} B, ${digest})`);
    }
    await rename(partial, destination);
    return {
        ...verify(artifact, destination),
        resolution: 'downloaded',
        http: {
            status: response.status,
            etag: response.headers.get('etag'),
            lastModified: response.headers.get('last-modified')
        }
    };
}

async function ensureFile(
    artifact: LockArtifact,
    cacheRoot: string,
    mode: 'check' | 'build'
): Promise<ArtifactEvidence> {
    const destination = artifactPath(cacheRoot, artifact);
    if (existsSync(destination)) return verify(artifact, destination);

    for (const seed of artifact.seeds ?? []) {
        // Seeds are package-relative paths. They are immutable T21/T22 scratch
        // archives, so verifying them is enough before hard-linking. The cwd
        // fallback preserves older shell habits; the canonical location is the
        // cinematic package root.
        const candidates = [resolveRepoPath(seed), join(process.cwd(), seed)];
        const resolvedSeed = candidates.find((candidate) => existsSync(candidate));
        if (resolvedSeed === undefined) continue;
        const evidence = verify(artifact, resolvedSeed);
        if (mode === 'check') {
            return { ...evidence, localPath: destination, resolution: 'seed', seed: relativeToRepo(resolvedSeed) };
        }
        linkOrCopy(resolvedSeed, destination);
        return { ...verify(artifact, destination), resolution: 'seed', seed: relativeToRepo(resolvedSeed) };
    }

    assert(mode === 'build', `${artifact.id}: missing from cache and no verified seed is available at ${destination}`);
    return downloadArtifact(artifact, destination);
}

function extractArchive(artifact: LockArtifact, cacheRoot: string, mode: 'check' | 'build'): { path: string; reused: boolean } {
    assert(artifact.extract !== undefined, `artifact ${artifact.id} has no extraction recipe`);
    const destination = extractionPath(cacheRoot, artifact);
    const marker = artifact.extract.expectedTopLevel;
    if (existsSync(join(destination, marker))) return { path: destination, reused: true };
    assert(mode === 'build', `${artifact.id}: extraction missing at ${destination}`);
    removeIfPresent(destination);
    ensureDir(destination);
    const archive = artifactPath(cacheRoot, artifact);
    if (artifact.kind === 'tar.xz') {
        runCommand('tar', ['-xJf', archive, '-C', destination], {
            logPath: join(cacheRoot, 'logs', `extract-${artifact.id}.log`),
            timeoutMs: 10 * 60 * 1000
        });
    } else if (artifact.kind === 'zip') {
        runCommand('unzip', ['-q', '-o', archive, '-d', destination], {
            logPath: join(cacheRoot, 'logs', `extract-${artifact.id}.log`),
            timeoutMs: 10 * 60 * 1000
        });
    } else {
        throw new Error(`artifact ${artifact.id} is not an archive`);
    }
    assert(existsSync(join(destination, marker)), `extraction did not produce ${marker} in ${destination}`);
    return { path: destination, reused: false };
}

/**
 * Zip members are material maps inside an ambientCG archive. Selecting the
 * member by exact name + hash means a changed upstream ZIP cannot silently
 * replace a map used by the recipe.
 */
function extractZipMemberWithArchive(
    artifact: LockArtifact,
    archive: LockArtifact,
    cacheRoot: string,
    mode: 'check' | 'build'
): ArtifactEvidence {
    const destination = artifactPath(cacheRoot, artifact);
    if (existsSync(destination)) return { ...verify(artifact, destination), resolution: 'zip-member' };
    assert(mode === 'build', `${artifact.id}: missing extracted member at ${destination}`);
    const archivePath = artifactPath(cacheRoot, archive);
    const member = artifact.member;
    assert(member !== undefined, `zip-member ${artifact.id} has no member`);
    const result = spawnSync('unzip', ['-p', archivePath, member], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    assert(result.status === 0, `unzip -p failed for ${artifact.id}: ${String(result.stderr ?? '')}`);
    const data = result.stdout as Buffer;
    assert(data.length === artifact.bytes, `${artifact.id}: member bytes ${data.length} != ${artifact.bytes}`);
    assert(sha256Buffer(data) === artifact.sha256, `${artifact.id}: member sha256 mismatch`);
    ensureDir(join(destination, '..'));
    writeFileSync(destination, data);
    return { ...verify(artifact, destination), resolution: 'zip-member' };
}

export async function ensureCache(
    lock: DownloadLock,
    cacheRoot: string,
    mode: 'check' | 'build'
): Promise<CacheReport> {
    ensureDir(cacheRoot);
    const byId = new Map(lock.artifacts.map((artifact) => [artifact.id, artifact]));
    const evidence: ArtifactEvidence[] = [];
    const extractions: CacheReport['extractions'] = [];
    const missing: string[] = [];

    for (const artifact of lock.artifacts) {
        if (artifact.kind === 'zip-member') continue;
        try {
            evidence.push(await ensureFile(artifact, cacheRoot, mode));
        } catch (error) {
            if (mode === 'check') {
                missing.push(`${artifact.id}: ${error instanceof Error ? error.message : String(error)}`);
                continue;
            }
            throw error;
        }
        if (artifact.extract !== undefined) {
            try {
                extractions.push({ artifact: artifact.id, ...extractArchive(artifact, cacheRoot, mode) });
            } catch (error) {
                if (mode === 'check') missing.push(`${artifact.id}: ${error instanceof Error ? error.message : String(error)}`);
                else throw error;
            }
        }
    }

    for (const artifact of lock.artifacts) {
        if (artifact.kind !== 'zip-member') continue;
        const archiveId = artifact.archiveId;
        assert(archiveId !== undefined, `zip-member ${artifact.id} has no archiveId`);
        const archiveArtifact = byId.get(archiveId);
        assert(archiveArtifact !== undefined, `zip-member ${artifact.id} has no archive`);
        const archiveEvidence = evidence.find((item) => item.id === archiveArtifact.id);
        if (archiveEvidence === undefined || !archiveEvidence.verified) {
            missing.push(`${artifact.id}: archive ${archiveArtifact.id} is not verified`);
            continue;
        }
        try {
            evidence.push(extractZipMemberWithArchive(artifact, archiveArtifact, cacheRoot, mode));
        } catch (error) {
            if (mode === 'check') missing.push(`${artifact.id}: ${error instanceof Error ? error.message : String(error)}`);
            else throw error;
        }
    }

    return { cacheRoot, mode, artifacts: evidence, extractions, missing };
}

/**
 * Install the pinned MPFB extension into the isolated BLENDER_USER_RESOURCES.
 * Blender 4.5 needs `-r user_default` (not `-r user`); this is one of the T21
 * API deviations promoted into the tracked pipeline.
 */
export function ensureMpfbExtension(
    blender: string,
    archivePath: string,
    userResources: string,
    env: NodeJS.ProcessEnv,
    logDir: string
): { installed: boolean; version: string | null; root: string } {
    const root = join(userResources, 'extensions', 'user_default', 'mpfb');
    const manifest = join(root, 'blender_manifest.toml');
    if (existsSync(manifest)) {
        const version = readText(manifest).match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
        return { installed: true, version, root };
    }
    runCommand(
        blender,
        ['-b', '--factory-startup', '--command', 'extension', 'install-file', '-r', 'user_default', '-e', archivePath],
        { env, logPath: join(logDir, 'mpfb-install.log'), timeoutMs: 5 * 60 * 1000 }
    );
    assert(existsSync(manifest), `MPFB extension install did not produce ${manifest}`);
    const version = readText(manifest).match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
    return { installed: true, version, root };
}

export function ensureSystemData(
    systemExtraction: string,
    mpfbDataRoot: string,
    mode: 'check' | 'build'
): { files: number; mode: 'existing' | 'linked' | 'copied' | 'mixed' } {
    if (existsSync(join(mpfbDataRoot, 'clothes'))) {
        const result = spawnSync('find', [mpfbDataRoot, '-type', 'f'], { encoding: 'utf8' });
        const count = result.stdout?.trim().split('\n').filter(Boolean).length ?? 0;
        return { files: count, mode: 'existing' };
    }
    assert(mode === 'build', `MPFB system data missing at ${mpfbDataRoot}`);
    const counts = mirrorTree(systemExtraction, mpfbDataRoot);
    const modes = new Set(['linked', 'copied', 'existing'].filter((key) => counts[key as 'linked' | 'copied' | 'existing'] > 0));
    return { files: counts.files, mode: modes.size === 1 ? (Array.from(modes)[0] as 'linked' | 'copied' | 'existing') : 'mixed' };
}

export function verifyBlender(blender: string, env: NodeJS.ProcessEnv, logDir: string): string {
    const result = runCommand(blender, ['--version'], { env, logPath: join(logDir, 'blender-version.log'), timeoutMs: 60_000 });
    const firstLine = result.stdout.split('\n')[0]?.trim() ?? '';
    assert(firstLine.startsWith('Blender 4.5.17'), `unexpected Blender version: ${firstLine}`);
    return firstLine;
}

export function summarizeCache(report: CacheReport): { downloaded: number; cached: number; seeds: number; missing: number; bytes: number } {
    const downloaded = report.artifacts.filter((item) => item.resolution === 'downloaded').length;
    const seeds = report.artifacts.filter((item) => item.resolution === 'seed').length;
    const cached = report.artifacts.filter((item) => item.resolution === 'cache' || item.resolution === 'zip-member').length;
    const bytes = report.artifacts.reduce((total, item) => total + item.localBytes, 0);
    return { downloaded, cached, seeds, missing: report.missing.length, bytes };
}
