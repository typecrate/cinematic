/**
 * Provenance and lock records for the T37 roster.
 *
 * Raw sources stay in `Temp/t33/`; license evidence captured during T37 lives in
 * `Temp/t37/provenance/`. The tracked lock file records exact URLs, byte counts,
 * sha256 digests, authors, licenses, modifications and the hashes of the
 * archived evidence so a future promotion can prove what was used without
 * re-downloading or trusting a mutable third-party page.
 *
 * Attribution obligations:
 *  - vinish.dev models: CC BY 4.0, credit "Title" by vinish.dev
 *    (https://vinish.dev/free-3d-models/), CC BY 4.0, and state modifications.
 *  - Old Deer Male: CC0 1.0, no attribution required (credit retained anyway).
 *  - 0 A.D. deer walk (CC BY-SA 3.0) was archived as an option but NOT used, so
 *    no share-alike obligation attaches to the elk clips. The authored elk Walk
 *    is original work on a CC0 rig.
 */

import { existsSync } from 'node:fs';
import { resolveRepoPath } from './util';
import { BLENDER_SHA256, BLENDER_URL, BLENDER_VERSION, fileRecord, readJson, RECIPE_PATH, sha256File, type JsonRecord } from './util';
import { arrayEach, objectEach } from '@presource/core';

export type EvidenceSpec = { id: string; path: string; label: string; appliesTo: string[] };

/** Evidence captured under `Temp/t37/provenance/` (paths repo-relative). */
export const EVIDENCE: EvidenceSpec[] = [
    { id: 'vinish-license-excerpt', path: 'Temp/t37/provenance/vinish-license-excerpt.txt', label: 'vinish.dev licence/credit excerpt extracted from the archived model-library page', appliesTo: ['grizzly-bear', 'bay-horse', 'donkey', 'herring-gull'] },
    { id: 'vinish-license-page', path: 'Temp/t37/provenance/vinish-root.html', label: 'vinish.dev model library page incl. CC BY 4.0 licence text and credit format', appliesTo: ['grizzly-bear', 'bay-horse', 'donkey', 'herring-gull'] },
    { id: 'cc-by-4.0', path: 'Temp/t37/provenance/cc-by-4.0-legalcode.txt', label: 'Creative Commons Attribution 4.0 legal code', appliesTo: ['grizzly-bear', 'bay-horse', 'donkey', 'herring-gull'] },
    { id: 'oga-old-deer-male', path: 'Temp/t37/provenance/oga-old-deer-male.html', label: 'OpenGameArt Old Deer Male page: author CDmir, CC0, file deer1.blend', appliesTo: ['elk'] },
    { id: 'oga-old-deer-male-excerpt', path: 'Temp/t37/provenance/oga-old-deer-male-license-excerpt.txt', label: 'Old Deer Male author/licence/file excerpt from the archived OGA page', appliesTo: ['elk'] },
    { id: 'cc0-1.0', path: 'Temp/t37/provenance/cc0-1.0-legalcode.txt', label: 'Creative Commons CC0 1.0 legal code', appliesTo: ['elk'] },
    { id: 'cc-by-sa-3.0', path: 'Temp/t37/provenance/cc-by-sa-3.0-legalcode.txt', label: 'CC BY-SA 3.0 legal code (0 A.D. option, archived; not used)', appliesTo: [] }
];

export function evidenceRecords(): Array<{ id: string; path: string; label: string; appliesTo: string[]; bytes: number; sha256: string }> {
    return EVIDENCE.filter((entry) => existsSync(entry.path)).map((entry) => {
        const record = fileRecord(entry.path);
        return { id: entry.id, path: entry.path, label: entry.label, appliesTo: entry.appliesTo, bytes: record.bytes, sha256: record.sha256 };
    });
}

export type OutputRecord = { species: string; path: string; bytes: number; sha256: string; report: string; reportSha256: string };

/**
 * Build the tracked lock record. `outputs` are only present after a successful
 * conversion run; the source half is always emitted so `--check` can prove the
 * archived raws before Blender is involved.
 */
export function buildLock(options: {
    species: Array<{ id: string; source: { file: string; url: string; bytes: number; sha256: string; author: string; license: string; licenseUrl: string; copyright?: string } }>;
    outputs: OutputRecord[];
    modifications: Record<string, string[]>;
    recipeSha256?: string;
}): JsonRecord {
    const sourceRecords: JsonRecord[] = [];
    arrayEach(options.species, ({ value }) => {
        const source = fileRecord(resolveRepoPath(value.source.file));
        const modifications = options.modifications[value.id] ?? [];
        sourceRecords.push({
            species: value.id,
            url: value.source.url,
            bytes: value.source.bytes,
            sha256: value.source.sha256,
            archived: source,
            author: value.source.author,
            license: value.source.license,
            licenseUrl: value.source.licenseUrl,
            copyright: value.source.copyright ?? null,
            modifications
        });
    });
    const outputs: JsonRecord[] = options.outputs.map((output) => ({
        species: output.species,
        path: output.path,
        bytes: output.bytes,
        sha256: output.sha256,
        report: { path: output.report, sha256: output.reportSha256 }
    }));
    const evidence = evidenceRecords();
    // The 0 A.D. walk was archived as a rejected option and never retargeted.
    // Recording its URL/hash/licence proves the CC BY-SA clip did not enter the
    // pipeline; no share-alike obligation therefore attaches to the elk output.
    const unusedOptions: JsonRecord[] = [];
    const daePath = resolveRepoPath('Temp/t33/dae_deer_walk_01.dae');
    if (existsSync(daePath)) {
        const dae = fileRecord(daePath);
        unusedOptions.push({
            option: '0 A.D. deer walk retarget for elk',
            used: false,
            reason: 'Authored an original CC0 Walk instead so the elk output carries no CC BY-SA obligation. The DAE stays archived only as evidence.',
            urls: [
                'https://svn.wildfiregames.com/public/ps/trunk/binaries/data/mods/public/art/animation/quadraped/deer_walk_01.dae',
                'https://svn.wildfiregames.com/public/ps/trunk/binaries/data/mods/public/art/animation/quadraped/deer_walk_02.dae'
            ],
            archived: dae,
            license: 'CC BY-SA 3.0',
            licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/'
        });
    }
    const obligations: JsonRecord = {
        'CC BY 4.0': {
            appliesTo: ['grizzly-bear', 'bay-horse', 'donkey', 'herring-gull'],
            requirement: 'Credit the author and state modifications. Suggested line: "<Title>" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0, decimated for runtime.',
            shareAlike: false
        },
        'CC0 1.0': { appliesTo: ['elk'], requirement: 'No attribution required; credit retained as "Old Deer Male" by CDmir (OpenGameArt).', shareAlike: false },
        'CC BY-SA 3.0 (0 A.D. walk, NOT used)': {
            appliesTo: [],
            requirement: 'No derived clip was shipped, so no share-alike obligation attaches. Keep the archive only as rejected-option evidence.',
            shareAlike: false
        }
    };
    const validation: JsonRecord = {};
    for (const [key, file, note] of [
        ['schemaValidation', 'Temp/t37/reports/schema-validation.txt', 'cinematic-core parse_asset_json/parse_assembly_json + AssemblyLibrary resolve'],
        ['renderEvidence', 'Temp/t37/reports/render-report.json', 'Blender re-import render report for idle/walk/run frames']
    ] as Array<[string, string, string]>) {
        const resolved = resolveRepoPath(file);
        if (existsSync(resolved)) validation[key] = { ...fileRecord(resolved), note };
    }
    return {
        schema: 'animal-authoring.lock/v1',
        roster: 'T37',
        recipe: { path: 'packages/typecrate/cinematic/tools/animal-authoring/recipe/animals.recipe.json', sha256: options.recipeSha256 ?? sha256File(RECIPE_PATH) },
        blender: { version: BLENDER_VERSION, url: BLENDER_URL, sha256: BLENDER_SHA256 },
        sources: sourceRecords,
        evidence,
        licenses: obligations,
        unusedOptions,
        validation,
        promotion: {
            performed: false,
            targetPattern: 'assets/animals/<species>.glb',
            publicPathPattern: 'public/assets/animals/<species>.glb',
            manifests: 'Temp/t37/out/assemblies/<species>.{asset,assembly}.json',
            note: 'T37 stops before runtime/catalog/public promotion; the manifests were validated against the runtime validators but not registered in the app catalog.'
        },
        outputs,
        notes: [
            'Raw sources are Temp-only; this lock records their hashes but no public path.',
            'Outputs remain Temp-only until a promotion task updates the cinematic catalog.',
            'Vinish models are self-published CC BY 4.0 game-grade assets; no photoreal claim is made.'
        ]
    };
}

/** Read back a lock for incremental runs/reporting. */
export function readLock(path: string): JsonRecord {
    return readJson<JsonRecord>(path);
}

/** Modification list per species, shared by lock and assembly descriptors. */
export function modificationsFor(species: { pipeline: string; targetTris: number }): string[] {
    if (species.pipeline === 'blend-convert') {
        return [
            'Loaded CC0 Blender 2.76 source in Blender 4.5.9 and rebuilt legacy materials as glTF PBR (baseColor + normal maps).',
            'Baked IK-constrained actions to FK bone animation and removed IK constraints for clean glTF export.',
            'Authored an original in-place Walk clip (procedural FK gait, 32 frames @ 24 fps); no 0 A.D. CC BY-SA clip was used.',
            'Normalised scale to metres, grounded feet at Y=0 and oriented the model to +Z forward.',
            'Clamped every clip to the ground per frame and closed loop seams on the exported curves.',
            'Downscaled the 1024 source maps to 512 for the 4.9k-tri asset and excluded the authoring camera, lights and ground plane.'
        ];
    }
    return [
        `Decimated skinned meshes toward ~${species.targetTris.toLocaleString('en-US')} triangles while preserving UVs, weights and silhouette-relevant detail.`,
        'Stripped clearcoat material extensions to plain metallic/roughness PBR and preserved alpha/double-sided policy.',
        'Re-exported all source clips with the original rig; clamped each clip to the ground per frame and closed loop seams.',
        'Re-embedded 512 px / 256 px textures (already within the 1K policy) and MikkTSpace tangents for normal maps.'
    ];
}

export function summariesFor(report: JsonRecord): JsonRecord {
    const result: JsonRecord = {};
    objectEach(report, ({ key, value }) => {
        if (key !== 'species') result[key] = value;
    });
    return result;
}
