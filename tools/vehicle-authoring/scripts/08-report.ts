// Stage 08 — fold every stage's output into one machine-readable summary.
//
// Nothing is recomputed here: this stage exists so the hand-off has a single artefact with the
// asset metrics, resolved assembly facts, provenance/licence declarations and check results,
// instead of a dozen JSON files that a reviewer has to cross-reference by hand.
//
// T43 changed the hand-off: the local descriptor format (`src/assembly.ts`) is gone, so the
// assembly facts now come from `report/manifest-report.json` (what stage 05 emitted) and
// `report/resolved-assemblies.json` (what cinematic-core RESOLVED from those manifests).
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/08-report.ts
//
// Outputs: Temp/t43/report/t43-summary.json

import { join } from 'node:path';
import type { Inspection } from '../src/inspect';
import { defaultOutputRoot, formatBytes, readJson, writeJson } from '../src/io';
import { summarizeVram } from '../src/vram';

/** Metrics row as written by stage 03. */
type MetricsRow = {
    file: string;
    role: string | null;
    bytes: number;
    triangles: number;
    vertices: number;
    textures: number;
    textureBytes: number;
    vramBytes: number;
    animations: { name: string; duration: number; channels: number; paths: string[] }[];
    bounds: { min: number[]; max: number[] } | null;
    ok: boolean;
};

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const metrics = await readJson<{ assets: MetricsRow[] }>(join(root, 'report', 'metrics.json'));
    const validation = await readJson<{ files: Inspection[] }>(join(root, 'report', 'validation.json'));
    const verification = await readJson<{ checkCount: number; failures: number }>(join(root, 'report', 'verification.json'));
    const manifestReport = await readJson<Record<string, unknown>>(join(root, 'report', 'manifest-report.json'));
    const resolved = await readJson<{
        resolved: {
            path: string;
            leaves: number;
            groups: number;
            size: [number, number, number];
            minY: number;
            assets: Record<string, number>;
        }[];
    }>(join(root, 'report', 'resolved-assemblies.json'));
    const lock = await readJson<{
        verifiedAt: string;
        outputs: Record<string, { license: string; name: string; note: string }>;
        sources: { id: string; kind: string; page: string; license: string; author: string; bytes: number; sha256: string }[];
        evidence: { id: string; page: string; license: string; author: string; sha256: string }[];
    }>(join(root, 'sources.lock.json'));

    const builds: Record<string, unknown> = {};
    for (const [id, file] of [
        ['car', 'report/car-build.json'],
        ['tank', 'report/tank-build.json'],
    ] as const) {
        builds[id] = await readJson<Record<string, unknown>>(join(root, file));
    }

    const totals = metrics.assets.reduce(
        (accumulator, asset) => ({
            triangles: accumulator.triangles + asset.triangles,
            vertices: accumulator.vertices + asset.vertices,
            bytes: accumulator.bytes + asset.bytes,
            textureBytes: accumulator.textureBytes + asset.textureBytes,
            vramBytes: accumulator.vramBytes + asset.vramBytes,
            textures: accumulator.textures + asset.textures,
        }),
        { triangles: 0, vertices: 0, bytes: 0, textureBytes: 0, vramBytes: 0, textures: 0 },
    );

    // T65: the gross sum is the worst case where every GLB uploads its own images. Deduplicate the
    // actual embedded bytes so the summary also states the unique-content figure (T55d finding 3).
    const vram = await summarizeVram(validation.files.map((file) => ({ path: file.file, inspection: file })));

    const summary = {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/08-report.ts',
        policy: 'Outputs live under Temp/t43 only; nothing is promoted to public/ or the catalog by this pipeline.',
        outputs: lock.outputs,
        sources: lock.sources.map((source) => ({
            id: source.id,
            kind: source.kind,
            page: source.page,
            license: source.license,
            author: source.author,
            bytes: source.bytes,
            bytesLabel: formatBytes(source.bytes),
            sha256: source.sha256,
        })),
        evidence: lock.evidence.map((entry) => ({
            id: entry.id,
            page: entry.page,
            license: entry.license,
            author: entry.author,
            sha256: entry.sha256,
        })),
        assets: metrics.assets.map((asset) => ({
            ...asset,
            bytesLabel: formatBytes(asset.bytes),
            textureBytesLabel: formatBytes(asset.textureBytes),
            vramLabel: formatBytes(asset.vramBytes),
        })),
        totals: {
            ...totals,
            bytesLabel: formatBytes(totals.bytes),
            textureBytesLabel: formatBytes(totals.textureBytes),
            vramLabel: formatBytes(totals.vramBytes),
            // Gross = sum of per-GLB VRAM; unique = gross minus byte-identical image copies.
            vramGrossBytes: vram.grossBytes,
            vramGrossLabel: formatBytes(vram.grossBytes),
            vramDuplicatedBytes: vram.duplicatedBytes,
            vramDuplicatedLabel: formatBytes(vram.duplicatedBytes),
            vramUniqueBytes: vram.uniqueBytes,
            vramUniqueLabel: formatBytes(vram.uniqueBytes),
        },
        // Evidence for the duplication claim: both files and the image names for each byte-identical set.
        textureVram: {
            method: 'embedded image bufferView SHA-256; duplicated bytes charge each extra copy once',
            duplicateGroups: vram.duplicateGroups,
        },
        assemblies: resolved.resolved.map((assembly) => ({
            ...assembly,
            // The manifest report is the authoring side of the same assembly; carry its description of
            // the parameter bindings and limitations so the summary is self-contained.
            authoring: (manifestReport.assemblies as { id: string; components: number; groups: string[] }[] | undefined)?.find(
                (entry) => assembly.path.endsWith(`${entry.id}.assembly.json`),
            ),
        })),
        parameters: manifestReport.parameters,
        limitations: manifestReport.limitations,
        checks: {
            validationFiles: validation.files.length,
            validationFailures: validation.files.filter((file) => !file.ok).length,
            verificationChecks: verification.checkCount,
            verificationFailures: verification.failures,
        },
        builds,
    };

    await writeJson(join(root, 'report', 't43-summary.json'), summary);

    console.log(
        `[08] ${metrics.assets.length} asset(s), ${summary.totals.triangles} triangles, ` +
            `${summary.totals.bytesLabel} files, ${summary.totals.vramLabel} VRAM gross / ` +
            `${summary.totals.vramUniqueLabel} unique, ` +
            `${resolved.resolved.length} resolved assembly(ies), ${verification.checkCount} check(s)`,
    );
    for (const asset of summary.assets) {
        console.log(`  ${asset.file}: ${asset.triangles} tris, ${asset.bytesLabel}, VRAM ${asset.vramLabel}`);
    }
}

await main();
