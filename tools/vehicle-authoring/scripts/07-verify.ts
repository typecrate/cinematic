// Stage 07 — acceptance gate for the authored assets, manifests and licence evidence.
//
// This gate is deliberately independent of the authoring stages: it re-reads the shipped bytes, the
// emitted manifests, and the archived licence evidence, and it validates the descriptors with the REAL
// cinematic-core parser (`parse_asset_json` / `parse_assembly_json` / `AssemblyLibrary::resolve`) via the
// Rust harness in `Temp/t43/schema-check` — never with a local schema model.
//
// Checks:
//  1. structural GLB validity + no cameras/lights/helpers + UVs/tangents on every primitive;
//  2. trademark: no BMW/BBS/Brembo/Firestone strings inside any shipped GLB, and the guarded texture
//     regions are blank in BOTH the base colour and the NORMAL map (decoded pixels, not manifest
//     claims) — plus the source PNGs are decoded to prove each guarded region really carried a mark and
//     that the shipped region is not a downscaled/flipped copy of the source;
//  3. licence evidence: the pinned Sketchfab record/page, author page, CC BY 4.0 deed/legalcode, the
//     OpenGameArt t-34/85 page, the ambientCG Paint003/MetalPlates013 pages and the CC0 1.0
//     deed/legalcode are present and byte-identical, and each document really states its licence;
//  4. descriptor schema: every asset/assembly manifest parses and resolves through cinematic-core, the
//     resolved leaves satisfy the one-asset-referenced-N-times contract, every group is `play:false`,
//     the clip indices fit the asset each group drives, and the tank claims NO separate gun leaf;
//  5. clip semantics measured from the GLBs: full turn = 360° (key-accurate), steering range = 40°,
//     the turret's yaw CARRIES the gun (subtree orbit measurement) and gun pitch raises the carried
//     subtree with elevation on the negative X rotation (the measured sign convention);
//  6. texture budget (T43 total as the ceiling) and grounded rest/swept assembly bounds.
//
// Usage: yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/07-verify.ts
// Outputs: Temp/t43/report/verification.json

import { spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';
import type { Inspection } from '../src/inspect';
import { inspectDocument } from '../src/inspect';
import { parseGlb } from '../src/gltf';
import type { DecodedImage } from '../src/png';
import {
    decodePng,
    discStats,
    normalDiscStats,
    normalRegionStats,
    regionDifference,
    regionStats,
} from '../src/png';
import { defaultOutputRoot, formatBytes, listFiles, readBytes, readJson, relativeToRepo, repoRoot, sha256Bytes, writeJson } from '../src/io';

/** One gate result. */
type Check = { id: string; ok: boolean; message: string; detail?: unknown };

/** Shapes read from stage outputs. */
type ValidationReport = { files: Inspection[] };
type CarBuild = {
    markRegions: {
        /** Stable region id from MARK_REGIONS ('rim-cap' / 'tyre-sidewall'). */
        id: string;
        kind: 'disc' | 'rect';
        /** Source PNG basenames; the verifier decodes them to prove the guard is not vacuous. */
        source: { base: string; normal: string };
        /** Shipped texture per map (next to the GLB-embedded bytes; hashes are checked separately). */
        baseColor: { texture: string; patched: boolean };
        normal: { texture: string; patched: boolean };
        centerRow?: number;
        centerCol?: number;
        radius?: number;
        rects?: { rowStart: number; rowEnd: number; colStart: number; colEnd: number }[];
        patched?: boolean;
    }[];
};
type SourcesLock = {
    verifiedAt: string;
    outputs: Record<string, { license: string; name: string }>;
    sources: { id: string; license: string; author: string; page: string; sha256: string; bytes: number }[];
    evidence: { id: string; page: string; license: string; author: string; sha256: string; bytes: number }[];
};
type AssetManifestLite = { id: string; source: { uri: string; animation?: { clip: number; autoplay: boolean } }; provenance: { license: string; attribution: string; author: string; url: string } };
type AssemblyManifestLite = {
    id: string;
    animation_groups?: Record<string, { clip: number; play: boolean }>;
    components: { name: string; asset?: string; assembly?: string; animation_group?: string }[];
};

/** Authored clip map: the indices the manifests must reference. */
const CLIP_MAP: Record<string, string[]> = {
    'car-wheel.glb': ['spin', 'spin-reverse', 'drive-steer', 'drive-steer-reverse', 'steer'],
    'tank-road-wheel.glb': ['spin', 'spin-reverse'],
    'tank-sprocket.glb': ['spin', 'spin-reverse'],
    'tank-idler.glb': ['spin', 'spin-reverse'],
    // T51: one combined asset. 0 = yaw, 1 = pitch; the gun is a child of the yaw node.
    'tank-turret.glb': ['yaw', 'pitch'],
};

/** Forbidden mark strings inside shipped GLB JSON. */
// T36 also banned the spelled-out name; keep it so a future exporter cannot reintroduce it.
// T51 adds the tyre brand actually moulded into the source (it was mis-attributed as BBS): Firestone.
const FORBIDDEN_IN_GLB = ['BMW', 'BBS', 'Brembo', 'Bayerische', 'Motoren', 'Firestone'];

/** Evidence documents that must be archived and byte-identical. */
const REQUIRED_EVIDENCE = [
    'sketchfab-e30-model',
    'sketchfab-e30-page',
    'sketchfab-author-page',
    'cc-by-4-0-deed',
    'cc-by-4-0-legalcode',
    // T51: the tank's sources now have archived licence evidence too.
    'opengameart-t34-85-page',
    'ambientcg-paint003-page',
    'ambientcg-metalplates013-page',
    'cc0-1-0-deed',
    'cc0-1-0-legalcode',
];

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const checks: Check[] = [];
    const add = (id: string, ok: boolean, message: string, detail?: unknown): void => {
        checks.push({ id, ok, message, ...(detail === undefined ? {} : { detail }) });
    };

    const validation = await readJson<ValidationReport>(join(root, 'report', 'validation.json'));
    const inspections = new Map(validation.files.map((inspection) => [inspection.file, inspection]));
    const lock = await readJson<SourcesLock>(join(root, 'sources.lock.json'));
    const carBuild = await readJson<CarBuild>(join(root, 'report', 'car-build.json'));

    // --- 1. structural validity -------------------------------------------------
    for (const inspection of validation.files) {
        add(`${inspection.file}.valid`, inspection.ok, `${inspection.file} passes structural validation`, {
            errors: inspection.checks.filter((check) => check.severity === 'error').map((check) => `${check.id}: ${check.message}`),
        });
        add(
            `${inspection.file}.uvTangents`,
            inspection.primitives.every((primitive) => primitive.uvChannels > 0 && primitive.hasTangents),
            `${inspection.file}: ${inspection.primitives.length} primitive(s) carry UVs and tangents`,
        );
        add(
            `${inspection.file}.noHelpers`,
            !inspection.checks.some((check) => check.id.startsWith('content.camera') || check.id === 'content.lights'),
            `${inspection.file}: no cameras or lights`,
        );
        // T36 parity: the shipped bytes are still the inspected bytes. The core asset schema has no
        // hash field, so the inspection report records the digest and the gate recomputes it.
        const bytes = await readBytes(join(repoRoot(), inspection.file));
        add(
            `${inspection.file}.hash`,
            inspection.sha256 !== null && sha256Bytes(bytes) === inspection.sha256,
            `${inspection.file}: sha256 matches the inspection report (${sha256Bytes(bytes).slice(0, 12)}…)`,
        );
        // T36 parity: texture count per file (the global budget check below covers VRAM/size).
        add(
            `${inspection.file}.textures`,
            inspection.textureCount <= 16,
            `${inspection.file}: ${inspection.textureCount} texture(s), max ${Math.max(0, ...inspection.images.map((image) => Math.max(image.width, image.height)))}px`,
        );
        // T36 parity: clips must never animate a scene root — the runtime owns root transforms.
        if (inspection.animations.length > 0) {
            const rootNodes = new Set(inspection.rootNodes);
            for (const animation of inspection.animations) {
                add(
                    `${inspection.file}.clip.${animation.name}.root`,
                    animation.targetNodes.every((node) => !rootNodes.has(node)),
                    `${inspection.file}: clip ${animation.name} leaves the component root unanimated`,
                    { rootNodes: inspection.rootNodes, targets: animation.targetNodes },
                );
            }
        }
    }

    // --- 2. trademark strings + pixels ------------------------------------------
    for (const inspection of validation.files) {
        const absolute = join(repoRoot(), inspection.file);
        const json = JSON.stringify(parseGlb(await readBytes(absolute)).json);
        const hits = FORBIDDEN_IN_GLB.filter((mark) => json.includes(mark));
        add(`trademark.strings.${inspection.file}`, hits.length === 0, `${inspection.file}: no trademark strings`, { hits });
    }

    // Guarded texture regions come from the build report, so the verifier checks the region the patcher
    // claimed to clean rather than a hand-copied rectangle. T51 decodes BOTH shipped maps for every
    // region: the T47 blocker was that the tyre/rim NORMAL maps still carried the embossed marks while
    // the base-colour-only gate passed. The source PNGs are decoded too, so the gate can prove the guard
    // is not vacuous (the source really had a mark) and that the shipped region is not the source.
    const sourceTextureIndex = new Map<string, string>();
    for (const file of await listFiles(join(root, 'work', 'car', 'source'), (path) => path.endsWith('.png'))) {
        sourceTextureIndex.set(basename(file), file);
    }
    const decodedSources = new Map<string, DecodedImage>();
    const sourceImage = async (name: string): Promise<DecodedImage> => {
        const cached = decodedSources.get(name);
        if (cached) return cached;
        const path = sourceTextureIndex.get(name);
        if (!path) throw new Error(`07: source texture ${name} not found under Temp/t43/work/car/source`);
        const decoded = decodePng(await readBytes(path));
        decodedSources.set(name, decoded);
        return decoded;
    };

    for (const region of carBuild.markRegions) {
        for (const mapKind of ['baseColor', 'normal'] as const) {
            const entry = region[mapKind];
            const sourceName = mapKind === 'baseColor' ? region.source.base : region.source.normal;
            const image = decodePng(await readBytes(join(root, 'work', 'car', 'tex', entry.texture)));
            const source = await sourceImage(sourceName);
            const scale = image.width / 4096;
            const metric = mapKind === 'normal' ? 'normal' : 'luminance';

            if (region.kind === 'disc') {
                if (region.centerRow === undefined || region.centerCol === undefined || region.radius === undefined) {
                    add(`trademark.pixels.${region.id}.${mapKind}`, false, `${entry.texture}: disc region without centre/radius`);
                    continue;
                }
                const centre = { row: region.centerRow * scale, column: region.centerCol * scale };
                const radius = region.radius * scale;
                // The blanked cap must be a flat fill: uniform luminance in the base colour, and a
                // constant normal (deviation from neutral has zero spread) in the normal map.
                const inner =
                    mapKind === 'normal'
                        ? normalDiscStats(image, centre, radius * 0.95)
                        : discStats(image, centre, radius * 0.85);
                const innerRange = inner.maxLuminance - inner.minLuminance;
                add(
                    `trademark.pixels.${region.id}.${mapKind}.uniform`,
                    innerRange <= 0.03,
                    `${entry.texture}: centre-cap disc is uniform (range ${innerRange.toFixed(4)})`,
                    { innerRange, pixels: inner.pixels },
                );
                // No bright glyph in the base colour.
                if (mapKind === 'baseColor') {
                    const full = discStats(image, centre, radius);
                    const bright = full.maxLuminance - full.meanLuminance;
                    add(
                        `trademark.pixels.${region.id}.${mapKind}.noGlyph`,
                        bright <= 0.25,
                        `${entry.texture}: no bright glyph inside the cap (max-mean ${bright.toFixed(4)})`,
                        { bright, max: full.maxLuminance, mean: full.meanLuminance },
                    );
                }
                // The SOURCE must really carry the embossed/printed mark inside the same disc.
                if (mapKind === 'normal') {
                    const sourceStats = normalDiscStats(source, { row: region.centerRow, column: region.centerCol }, region.radius * 0.95);
                    const sourceRange = sourceStats.maxLuminance - sourceStats.minLuminance;
                    add(
                        `trademark.source.${region.id}.${mapKind}.ink`,
                        sourceRange >= 0.1,
                        `source ${sourceName}: guarded cap carries a mark (deviation range ${sourceRange.toFixed(4)})`,
                        { sourceRange },
                    );
                }
                // And the shipped bytes must not still be the source in that disc.
                const box = {
                    rowStart: Math.max(0, Math.floor(region.centerRow - region.radius)),
                    rowEnd: Math.min(4096, Math.ceil(region.centerRow + region.radius)),
                    colStart: Math.max(0, Math.floor(region.centerCol - region.radius)),
                    colEnd: Math.min(4096, Math.ceil(region.centerCol + region.radius)),
                };
                const shippedBox = {
                    rowStart: Math.round(box.rowStart * scale),
                    rowEnd: Math.round(box.rowEnd * scale),
                    colStart: Math.round(box.colStart * scale),
                    colEnd: Math.round(box.colEnd * scale),
                };
                for (const flipped of [false, true]) {
                    const difference = regionDifference(image, shippedBox, source, box, metric, flipped);
                    // The normal map is flattened per column, so most pixels must differ from the
                    // source; the basecolour is AO-modulated and extremely dark (luminance < 0.08), so
                    // a fraction test is meaningless there — "not byte-identical" is the property the
                    // T51 gate asks for, and maxDelta tests exactly that.
                    const changed = metric === 'normal' ? difference.changedFraction >= 0.5 : difference.maxDelta > 1.5 / 255;
                    add(
                        `trademark.source.${region.id}.${mapKind}.changed${flipped ? 'Flipped' : ''}`,
                        changed,
                        `${entry.texture}: disc is not the ${flipped ? 'flipped ' : ''}downscaled source (${(difference.changedFraction * 100).toFixed(1)}% changed, max Δ ${(difference.maxDelta * 255).toFixed(1)}/255)`,
                        difference,
                    );
                }
                continue;
            }

            if (!region.rects) {
                add(`trademark.pixels.${region.id}.${mapKind}`, false, `${entry.texture}: rect region without coordinates`);
                continue;
            }
            for (const rect of region.rects) {
                const shippedRect = {
                    rowStart: Math.round(rect.rowStart * scale),
                    rowEnd: Math.round(rect.rowEnd * scale),
                    colStart: Math.round(rect.colStart * scale),
                    colEnd: Math.round(rect.colEnd * scale),
                };
                // Lettering inside a band makes single columns vary vertically; a per-column fill does not.
                const stats =
                    mapKind === 'normal'
                        ? normalRegionStats(image, shippedRect)
                        : regionStats(image, shippedRect);
                add(
                    `trademark.pixels.${region.id}.${mapKind}.band.${rect.rowStart}`,
                    stats.maxColumnSpread <= 0.03,
                    `${entry.texture}: band ${rect.rowStart}-${rect.rowEnd} has no lettering (column spread ${stats.maxColumnSpread.toFixed(4)})`,
                    { columnSpread: stats.maxColumnSpread, pixels: stats.pixels },
                );
                // The SOURCE must really carry a mark in the same band (guards silent region drift).
                if (mapKind === 'normal') {
                    const sourceStats = normalRegionStats(source, rect);
                    add(
                        `trademark.source.${region.id}.${mapKind}.ink.${rect.rowStart}`,
                        sourceStats.maxColumnSpread >= 0.1,
                        `source ${sourceName}: band ${rect.rowStart}-${rect.rowEnd} carries a mark (spread ${sourceStats.maxColumnSpread.toFixed(4)})`,
                        { sourceSpread: sourceStats.maxColumnSpread },
                    );
                }
                for (const flipped of [false, true]) {
                    const difference = regionDifference(image, shippedRect, source, rect, metric, flipped);
                    const changed = metric === 'normal' ? difference.changedFraction >= 0.5 : difference.maxDelta > 1.5 / 255;
                    add(
                        `trademark.source.${region.id}.${mapKind}.changed.${rect.rowStart}${flipped ? '.flipped' : ''}`,
                        changed,
                        `${entry.texture}: band ${rect.rowStart}-${rect.rowEnd} is not the ${flipped ? 'flipped ' : ''}downscaled source (${(difference.changedFraction * 100).toFixed(1)}% changed, max Δ ${(difference.maxDelta * 255).toFixed(1)}/255)`,
                        { changedFraction: difference.changedFraction, maxDelta: difference.maxDelta },
                    );
                }
            }
        }
    }

    // The pixel checks above decode the PNGs in `work/*/tex`. Prove those exact bytes are what the GLBs
    // embed, so a texture swapped between Blender and the exporter cannot bypass the mark check.
    const authoredTextureHashes = new Set<string>();
    for (const directory of [join(root, 'work', 'car', 'tex'), join(root, 'work', 'tank', 'tex')]) {
        for (const file of await listFiles(directory, (path) => path.endsWith('.png'))) {
            authoredTextureHashes.add(sha256Bytes(await readBytes(file)));
        }
    }
    for (const inspection of validation.files) {
        const document = parseGlb(await readBytes(join(repoRoot(), inspection.file)));
        const embedded = (document.json.images ?? []).map((image) => {
            const view = document.json.bufferViews![image.bufferView!];
            const start = view.byteOffset ?? 0;
            return sha256Bytes(document.bin!.subarray(start, start + view.byteLength));
        });
        add(
            `${inspection.file}.embeddedTextures`,
            embedded.length > 0 && embedded.every((hash) => authoredTextureHashes.has(hash)),
            `${inspection.file}: ${embedded.length} embedded image(s) are byte-identical to the checked PNGs`,
        );
    }

    // Manifests may name the marks only inside the attribution text (nominative reference).
    const manifestFiles = (await listFiles(join(root, 'out'), (path) => path.endsWith('.asset.json') || path.endsWith('.assembly.json'))).sort();
    for (const file of manifestFiles) {
        const raw = await readBytes(file);
        const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
        const withoutAttribution = JSON.stringify(parsed, (key, value) => (key === 'attribution' ? undefined : value));
        const hits = FORBIDDEN_IN_GLB.filter((mark) => withoutAttribution.includes(mark));
        add(`trademark.manifest.${relativeToRepo(file)}`, hits.length === 0, `${relativeToRepo(file)}: no mark outside attribution`, { hits });
    }

    // --- 3. licence evidence ----------------------------------------------------
    // T51: evidence IDs map to explicit archived file names. The old chained `.replace(...)` could not
    // express the new OpenGameArt / ambientCG / CC0 documents (and silently produced a nonsense name for
    // any id it did not know).
    const EVIDENCE_FILES: Record<string, string> = {
        'sketchfab-e30-model': 'sketchfab-e30.json',
        'sketchfab-e30-page': 'sketchfab-page.html',
        'sketchfab-author-page': 'sketchfab-author.html',
        'cc-by-4-0-deed': 'cc-by-4.0-deed.html',
        'cc-by-4-0-legalcode': 'cc-by-4.0-legalcode.txt',
        'opengameart-t34-85-page': 'opengameart-t34-85-page.html',
        'ambientcg-paint003-page': 'ambientcg-paint003-page.html',
        'ambientcg-metalplates013-page': 'ambientcg-metalplates013-page.html',
        'cc0-1-0-deed': 'cc0-1.0-deed.html',
        'cc0-1-0-legalcode': 'cc0-1.0-legalcode.txt',
    };
    for (const id of REQUIRED_EVIDENCE) {
        const record = lock.evidence.find((entry) => entry.id === id);
        if (!record) {
            add(`license.evidence.${id}`, false, `${id} missing from sources.lock.json`);
            continue;
        }
        const fileName = EVIDENCE_FILES[id];
        if (!fileName) {
            add(`license.evidence.${id}`, false, `${id} has no archived-file mapping`);
            continue;
        }
        const bytes = await readBytes(join(repoRoot(), 'Temp/t43/evidence', fileName));
        add(`license.evidence.${id}`, sha256Bytes(bytes) === record.sha256, `${id}: archived bytes match the pinned sha256`);
    }
    // T51: the evidence documents must actually SAY the licence the manifests claim, not merely exist.
    const evidenceText = async (id: string): Promise<string> => {
        const fileName = EVIDENCE_FILES[id];
        return new TextDecoder().decode(await readBytes(join(repoRoot(), 'Temp/t43/evidence', fileName)));
    };
    const ogaPage = await evidenceText('opengameart-t34-85-page');
    add(
        'license.opengameart.content',
        ogaPage.includes('Lotnik') && ogaPage.includes('CC0') && ogaPage.includes('Rudy.blend'),
        'OpenGameArt t-34/85 page records author Lotnik, licence CC0 and the Rudy.blend file',
    );
    for (const [id, material] of [
        ['ambientcg-paint003-page', 'Paint003'],
        ['ambientcg-metalplates013-page', 'MetalPlates013'],
    ] as const) {
        const page = await evidenceText(id);
        add(`license.${material}.content`, page.includes(material) && page.includes('CC0'), `ambientCG ${material} page states CC0`);
    }
    const cc0Deed = await evidenceText('cc0-1-0-deed');
    const cc0Legal = await evidenceText('cc0-1-0-legalcode');
    add(
        'license.cc0.content',
        cc0Deed.includes('CC0 1.0') && cc0Legal.includes('CC0 1.0 Universal'),
        'archived CC0 1.0 deed and legal code are the real documents',
    );
    const sketchfab = await readJson<{ license: { slug: string; url: string; label: string }; user: { username: string }; description: string }>(
        join(root, 'evidence', 'sketchfab-e30.json'),
    );
    add(
        'license.sketchfab.slug',
        sketchfab.license.slug === 'by' && sketchfab.license.url.includes('creativecommons.org/licenses/by/4.0'),
        `Sketchfab record licence is ${sketchfab.license.label} (${sketchfab.license.url})`,
    );
    add('license.sketchfab.author', sketchfab.user.username === 'TinoD2', `Sketchfab author is ${sketchfab.user.username}`);
    add(
        'license.sketchfab.archiveLink',
        sketchfab.description.includes('1Q90hgp1deq4El61YaqiDfI7eSyEpCtjE'),
        'Sketchfab description links the exact Drive archive that was downloaded',
    );
    add('license.output.car', lock.outputs.car?.license === 'CC-BY-4.0', `car output licence declared as ${lock.outputs.car?.license}`);
    add('license.output.tank', lock.outputs.tank?.license === 'CC0-1.0', `tank output licence declared as ${lock.outputs.tank?.license}`);

    // T36 parity: lock.unique — every pinned id appears exactly once across sources + evidence.
    const lockIds = [...lock.sources, ...lock.evidence].map((entry) => entry.id);
    add(
        'lock.unique',
        new Set(lockIds).size === lockIds.length,
        `lock contains ${new Set(lockIds).size} unique source/evidence record(s)`,
    );

    // --- 4. descriptor schema via cinematic-core --------------------------------
    const assetFiles = manifestFiles.filter((file) => file.endsWith('.asset.json'));
    const assemblyFiles = manifestFiles.filter((file) => file.endsWith('.assembly.json'));
    const harness = spawnSync(
        'cargo',
        [
            'run',
            '--offline',
            '-q',
            '--manifest-path',
            join(root, 'schema-check', 'Cargo.toml'),
            '--',
            ...assetFiles.map((file) => relativeToRepo(file).replace('Temp/t43/', '')),
            ...assemblyFiles.map((file) => relativeToRepo(file).replace('Temp/t43/', '')),
        ],
        {
            cwd: root,
            encoding: 'utf8',
            timeout: 10 * 60 * 1000,
            env: { ...process.env, CARGO_TARGET_DIR: join(root, 'schema-check', 'target') },
        },
    );
    const harnessOutput = `${harness.stdout ?? ''}\n${harness.stderr ?? ''}`;
    add('descriptor.cargo', harness.status === 0 && harnessOutput.includes('SCHEMA CHECK OK'), 'cinematic-core parsed, registered and resolved every manifest', {
        status: harness.status,
        tail: harnessOutput.trim().split('\n').slice(-6),
    });
    await writeJson(join(root, 'report', 'schema-check.log.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/07-verify.ts',
        command: `cargo run --offline --manifest-path Temp/t43/schema-check/Cargo.toml -- ${assetFiles.length} asset(s) ${assemblyFiles.length} assembly(ies)`,
        status: harness.status,
        output: harnessOutput,
    });

    // Resolved leaf facts parsed back out of the harness output.
    const resolved = new Map<string, { leaves: number; groups: number; size: [number, number, number]; minY: number; assets: Map<string, number>; groupsPlay: Map<string, boolean> }>();
    for (const line of harnessOutput.split('\n')) {
        const resolvedMatch = /^RESOLVED (\S+) leaves=(\d+) groups=(\d+) bounds=min\[([-\d.]+),([-\d.]+),([-\d.]+)\] max\[([-\d.]+),([-\d.]+),([-\d.]+)\] size\[([-\d.]+),([-\d.]+),([-\d.]+)\]/u.exec(line);
        if (resolvedMatch) {
            resolved.set(resolvedMatch[1], {
                leaves: Number(resolvedMatch[2]),
                groups: Number(resolvedMatch[3]),
                size: [Number(resolvedMatch[10]), Number(resolvedMatch[11]), Number(resolvedMatch[12])],
                minY: Number(resolvedMatch[5]),
                assets: new Map(),
                groupsPlay: new Map(),
            });
            continue;
        }
        // Unanimated leaves print `group=- clip=None play=None`, so the matcher must accept the whole
        // line: an asset without a group is a legitimate leaf and still counts toward reuse.
        const leafMatch = /^ {2}LEAF (\S+) asset=(\S+) uri=(\S+) group=(\S+) clip=(\S+) play=(\S+)/u.exec(line);
        if (leafMatch) {
            // Attach to the most recent assembly (the harness prints RESOLVED then its LEAF lines).
            const last = [...resolved.entries()].pop();
            if (!last) continue;
            const [, , assetId, , group, , play] = leafMatch;
            last[1].assets.set(assetId, (last[1].assets.get(assetId) ?? 0) + 1);
            if (group !== '-') last[1].groupsPlay.set(group, play === 'true');
        }
    }

    const reuse: Record<string, Record<string, number>> = {
        'out/assemblies/vehicle.car.e30-style.assembly.json': { 'asset.car.wheel': 4, 'asset.car.body': 1 },
        'out/assemblies/vehicle.tank.t34-85-inspired.assembly.json': {
            'asset.tank.road-wheel': 10,
            'asset.tank.track': 2,
            'asset.tank.sprocket': 2,
            'asset.tank.idler': 2,
            'asset.tank.hull': 1,
            // T51: ONE turret leaf (the gun is inside that GLB). A separate asset.tank.gun leaf is a
            // regression to the T47 blocker, so the gate below asserts its absence explicitly.
            'asset.tank.turret': 1,
        },
    };
    for (const [assemblyPath, expected] of Object.entries(reuse)) {
        const facts = resolved.get(assemblyPath);
        if (!facts) {
            add(`descriptor.resolve.${assemblyPath}`, false, `${assemblyPath} did not resolve`);
            continue;
        }
        for (const [assetId, count] of Object.entries(expected)) {
            const actual = facts.assets.get(assetId) ?? 0;
            add(`descriptor.reuse.${assemblyPath}.${assetId}`, actual === count, `${assetId}: ${actual} leaf/leaves (expected ${count})`);
        }
        add(
            `descriptor.play.${assemblyPath}`,
            [...facts.groupsPlay.values()].every((play) => play === false),
            `${assemblyPath}: every animation group is play=false`,
        );
        add(`descriptor.bounds.${assemblyPath}`, Math.abs(facts.minY) < 0.002, `${assemblyPath}: resolved min.y = ${facts.minY}`, {
            size: facts.size,
        });
    }

    // T51: the tank must not carry a gun leaf (or a gun asset manifest) any more, and its turret
    // component must point at the combined asset.
    const tankAssemblyFile = join(root, 'out', 'assemblies', 'vehicle.tank.t34-85-inspired.assembly.json');
    const tankAssembly = await readJson<AssemblyManifestLite>(tankAssemblyFile);
    add(
        'descriptor.turret.combined',
        tankAssembly.components.some((component) => component.name === 'turret' && component.asset === 'asset.tank.turret'),
        'tank assembly places the combined turret asset as a single leaf',
    );
    add(
        'descriptor.turret.noGunLeaf',
        !tankAssembly.components.some((component) => component.asset === 'asset.tank.gun'),
        'tank assembly claims no separate root-level gun placement',
    );
    add(
        'descriptor.turret.noGunManifest',
        !assetFiles.some((file) => file.endsWith('gun.asset.json')),
        'no gun.asset.json is emitted (the gun is inside tank-turret.glb)',
    );

    // T51: rest envelope (physical size) and swept envelope (culling box) are different numbers now:
    // traverse swings a 5 m barrel around the ring, so the combined turret's declared animation
    // envelope is an ~11 m disc. The rest envelope is composed by stage 05 from the REST bounds.
    const manifestReport = await readJson<{ restEnvelopes?: Record<string, { min: [number, number, number]; max: [number, number, number] }> }>(
        join(root, 'report', 'manifest-report.json'),
    );
    const rest = manifestReport.restEnvelopes?.tank;
    if (!rest) {
        add('bounds.rest.tank', false, 'report/manifest-report.json has no rest envelope for the tank');
    } else {
        const restSize = [rest.max[0] - rest.min[0], rest.max[1] - rest.min[1], rest.max[2] - rest.min[2]];
        add(
            'bounds.rest.tank',
            restSize[0] > 2.9 && restSize[0] < 3.3 &&
                restSize[1] > 2.5 && restSize[1] < 2.9 &&
                restSize[2] > 8.6 && restSize[2] < 9.4 &&
                Math.abs(rest.min[1]) < 0.002,
            `tank rest envelope ${restSize.map((value) => value.toFixed(2)).join(' × ')} m, min.y ${rest.min[1].toFixed(4)}`,
            { size: restSize, min: rest.min, max: rest.max },
        );
    }

    // T36 parity (bounds.metres): the resolved envelope must stay in credible metre-scale ranges.
    // The tank range includes the swept turret+gun disc (see above), so it is wider than the rest size.
    const SCALE_RANGES: Record<string, { size: [number, number, number]; label: string }> = {
        'out/assemblies/vehicle.car.e30-style.assembly.json': {
            size: [1.9, 1.6, 5.0],
            label: 'car',
        },
        'out/assemblies/vehicle.tank.t34-85-inspired.assembly.json': {
            size: [12.0, 4.0, 12.0],
            label: 'tank (swept)',
        },
    };
    for (const [assemblyPath, range] of Object.entries(SCALE_RANGES)) {
        const facts = resolved.get(assemblyPath);
        if (!facts) continue;
        add(
            `bounds.metres.${range.label}`,
            facts.size[0] > 1.0 && facts.size[0] <= range.size[0] &&
                facts.size[1] > 1.0 && facts.size[1] <= range.size[1] &&
                facts.size[2] > 3.0 && facts.size[2] <= range.size[2],
            `${range.label}: assembled size ${facts.size.map((value) => value.toFixed(2)).join(' × ')} m`,
            { limits: range.size },
        );
    }

    // Group clip indices must match the authored map. T51 tightened this: the old check compared every
    // group against the car wheel's five clips, which would let a turret group select clip 4 in a GLB
    // that only has two. Each group is now checked against the clip count of the asset(s) its
    // components reference (CLIP_MAP keyed by file name).
    const clipCountByAssetId = new Map<string, number>();
    for (const file of assetFiles) {
        const asset = await readJson<AssetManifestLite>(file);
        clipCountByAssetId.set(asset.id, CLIP_MAP[basename(asset.source.uri)]?.length ?? 0);
    }
    for (const file of assemblyFiles) {
        const assembly = await readJson<AssemblyManifestLite>(file);
        for (const [name, state] of Object.entries(assembly.animation_groups ?? {})) {
            const counts = assembly.components
                .filter((component) => component.animation_group === name)
                .map((component) => (component.asset ? clipCountByAssetId.get(component.asset) ?? 0 : 0));
            const clipCount = counts.length > 0 ? Math.min(...counts) : 0;
            const valid = Number.isInteger(state.clip) && clipCount > 0 && state.clip < clipCount;
            add(
                `descriptor.group.${assembly.id}.${name}`,
                valid,
                `${assembly.id}/${name} selects clip ${state.clip} of ${clipCount}`,
            );
        }
    }

    // Asset manifests: licence + attribution + bound positivity.
    const pinnedPages = new Set([...lock.sources, ...lock.evidence].map((entry) => entry.page));
    for (const file of assetFiles) {
        const asset = await readJson<AssetManifestLite>(file);
        add(`descriptor.asset.${asset.id}`, Boolean(asset.source.uri.endsWith('.glb')), `${asset.id}: uri ${asset.source.uri}`);
        // T40: no asset may autoplay a steer/yaw/pitch/spin clip; the runtime scrubs every clip.
        add(
            `descriptor.asset.autoplay.${asset.id}`,
            asset.source.animation === undefined || asset.source.animation.autoplay === false,
            `${asset.id}: autoplay ${asset.source.animation?.autoplay ?? 'n/a'}`,
        );
        add(
            `descriptor.asset.provenance.${asset.id}`,
            pinnedPages.has(asset.provenance.url),
            `${asset.id}: provenance url is a pinned source (${asset.provenance.url})`,
        );
        add(`descriptor.asset.license.${asset.id}`, Boolean(asset.provenance.license), `${asset.id}: licence ${asset.provenance.license}`);
        add(
            `descriptor.asset.attribution.${asset.id}`,
            asset.provenance.attribution.length > 20 && asset.provenance.attribution.length <= 1000,
            `${asset.id}: attribution text present (${asset.provenance.attribution.length} chars)`,
        );
    }

    // --- 5. clip semantics measured from the files ------------------------------
    for (const [file, expectedClips] of Object.entries(CLIP_MAP)) {
        const inspection = [...inspections.values()].find((candidate) => candidate.file.endsWith(file));
        if (!inspection) {
            add(`clip.${file}`, false, `${file} missing from the validation report`);
            continue;
        }
        add(
            `clip.${file}.order`,
            inspection.animations.map((animation) => animation.name).join(',') === expectedClips.join(','),
            `${file}: clip order ${inspection.animations.map((animation) => animation.name).join(',')}`,
        );
    }
    const wheel = [...inspections.values()].find((candidate) => candidate.file.endsWith('car-wheel.glb'))!;
    const driveSteer = wheel.animations.find((animation) => animation.name === 'drive-steer');
    add(
        'clip.car.driveSteer.channels',
        (driveSteer?.channels ?? 0) >= 2 && (driveSteer?.targetNodes.length ?? 0) === 2,
        'car-wheel drive-steer animates TWO nodes (roll + steer) in one clip',
        { channels: driveSteer?.channels, nodes: driveSteer?.targetNodes },
    );
    const carSpin = wheel.animations.find((animation) => animation.name === 'spin');
    add('clip.car.spin.turn', (carSpin?.sweepRangeDegrees ?? 0) > 300, `car-wheel spin sweeps ${carSpin?.sweepRangeDegrees}°`);
    const carSteer = wheel.animations.find((animation) => animation.name === 'steer');
    add(
        'clip.car.steer.range',
        (carSteer?.sweepRangeDegrees ?? 0) > 35 && (carSteer?.sweepRangeDegrees ?? 0) < 45,
        `car-wheel steer sweeps ${carSteer?.sweepRangeDegrees}° (±20)`,
    );

    const turret = [...inspections.values()].find((candidate) => candidate.file.endsWith('tank-turret.glb'))!;
    const yaw = turret.animations.find((animation) => animation.name === 'yaw');
    add(
        'clip.tank.yaw.turn',
        (yaw?.sweptKeyDegrees ?? 0) > 350 && (yaw?.sweptKeyDegrees ?? 0) <= 370,
        `tank turret yaw measured ${yaw?.sweptKeyDegrees}° over ${yaw?.duration}s of keys (declared 360°)`,
    );
    // T47 blocker: yaw rotated the turret shell only, because the gun was a sibling leaf. These gates
    // measure the GLB, not the descriptor's intent: the carried mesh set must contain the gun and the
    // carried centroid must actually orbit the joint.
    add(
        'clip.tank.yaw.carriesGun',
        (yaw?.carriedMeshNames ?? []).includes('tank-gun-barrel'),
        `tank turret yaw carries ${JSON.stringify(yaw?.carriedMeshNames ?? [])}`,
    );
    add(
        'clip.tank.yaw.orbit',
        Math.abs(yaw?.carriedOrbitDegrees ?? 0) > 330,
        `carried geometry orbits ${yaw?.carriedOrbitDegrees}° around the yaw joint`,
    );
    add(
        'clip.tank.yaw.orbitRadius',
        (yaw?.carriedOrbitRadius ?? 0) > 0.4 && (yaw?.carriedOrbitRadius ?? 0) <= 0.8,
        // T65: `carriedOrbitRadius` is the max carried MESH NODE ORIGIN distance (the gun node sits at
        // z=0.55 / trunnion); the vertex-centroid orbit is `carriedOrbitRadiusMin/Max` (0.51 m). Keep
        // the two measurements distinct in the evidence instead of calling both "radius".
        `gun node origin (trunnion) sits ${yaw?.carriedOrbitRadius} m from the yaw axis (expected ~0.55)`,
    );
    add(
        'clip.tank.yaw.rigid',
        Math.abs((yaw?.carriedOrbitRadiusMax ?? 0) - (yaw?.carriedOrbitRadiusMin ?? 0)) < 0.05,
        `carried vertex centroid orbit radius stays ${yaw?.carriedOrbitRadiusMin}–${yaw?.carriedOrbitRadiusMax} m (rigid orbit; distinct from the 0.55 m node origin)`,
    );
    const pitch = turret.animations.find((animation) => animation.name === 'pitch');
    // Elevation is a NEGATIVE rotation about +X for a +Z-forward barrel; the T47 finding was that the
    // descriptor claimed the opposite. Both the geometry (subtree max-Y) and the sign are gated.
    const muzzleRise = (pitch?.subtreeMaxYPeak ?? 0) - (pitch?.subtreeMaxYStart ?? 0);
    add(
        'clip.tank.pitch.elevation',
        muzzleRise > 0.4,
        `tank gun pitch raises the carried subtree by ${muzzleRise.toFixed(3)} m at peak`,
    );
    add(
        'clip.tank.pitch.sign',
        (pitch?.rotationXAtSubtreePeak ?? 0) < -10 && Math.abs(pitch?.rotationXAtSubtreePeak ?? 0) < 25,
        `peak elevation sits at quaternion X ${pitch?.rotationXAtSubtreePeak}° (elevation is negative X, measured)`,
    );
    add(
        'clip.tank.pitch.range',
        (pitch?.sweepRangeDegrees ?? 0) > 22 && (pitch?.sweepRangeDegrees ?? 0) < 30,
        `tank gun pitch sweeps ${pitch?.sweepRangeDegrees}° (0 → −20 → +6 → 0 keys)`,
    );

    // --- 6. texture budget + grounded bounds -----------------------------------
    const totals = validation.files.reduce(
        (accumulator, inspection) => ({
            vram: accumulator.vram + inspection.vramBytes,
            textureBytes: accumulator.textureBytes + inspection.textureBytes,
            maxImage: Math.max(accumulator.maxImage, ...inspection.images.map((image) => Math.max(image.width, image.height))),
        }),
        { vram: 0, textureBytes: 0, maxImage: 0 },
    );
    // T51: the budget is the T43 total (92.33 MiB) as a ceiling, not 128 MiB. Merging the gun into
    // the turret removes a whole duplicated paint set, so the shipped total must come in below it.
    const VRAM_CEILING = Math.round(92.33 * 1024 * 1024);
    add(
        'texture.budget',
        totals.vram <= VRAM_CEILING && totals.maxImage <= 1024,
        `texture budget: ${formatBytes(totals.vram)} VRAM (ceiling ${formatBytes(VRAM_CEILING)}), ${formatBytes(totals.textureBytes)} on disk, max image ${totals.maxImage}px`,
    );

    const failures = checks.filter((check) => !check.ok);
    await writeJson(join(root, 'report', 'verification.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/07-verify.ts',
        verifiedAt: new Date().toISOString(),
        checkCount: checks.length,
        failures: failures.length,
        checks,
        totals,
    });
    await writeJson(join(root, 'report', 'resolved-assemblies.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/07-verify.ts',
        resolved: [...resolved.entries()].map(([path, facts]) => ({
            path,
            leaves: facts.leaves,
            groups: facts.groups,
            size: facts.size,
            minY: facts.minY,
            assets: Object.fromEntries(facts.assets),
        })),
    });

    console.log(`[07] ${checks.length} check(s), ${failures.length} failure(s)`);
    for (const failure of failures) console.error(`  FAIL [${failure.id}] ${failure.message}`);
    if (failures.length > 0) throw new Error(`${failures.length} verification failure(s) — see report/verification.json`);
    console.log('[07] all verification checks passed');
}

await main();
