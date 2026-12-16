/**
 * T44 — core-native modular assembly descriptors.
 *
 * This module is the bridge between the authoring evidence (`Temp/...`) and the
 * *actual* runtime contract. It emits two formats that `cinematic-core` already
 * parses, and nothing invented:
 *
 *   - `cinematic.asset/v1` per component (head, body, armour, sword) — the
 *     `AssetFile` shape in `crates/core/src/asset.rs`. Every component is a
 *     *library definition*: it has no catalog row, it is not possessable on its own,
 *     and its declared bounds are the per-component ANIMATION envelope (rest union
 *     every sampled clip frame), never the rest bounds alone.
 *   - `cinematic.assembly/v1` per person — the `AssemblyFile` shape in
 *     `crates/core/src/assembly.rs`. The assembly root is the possessable entity;
 *     components are placed at identity because all four GLBs are exported from one
 *     armature in the same coordinates. All components join one shared group named
 *     `PEOPLE_ANIMATION_GROUP` whose `clip` is the exact index of `idle` in the
 *     pinned clip list.
 *
 * The offline `combined` GLB is deliberately NOT emitted as an assembly or an
 * asset definition: it is a debug/reference render only, and promoting it would
 * create a second possessable representation of the same person.
 *
 * Nothing here writes production files: build.ts writes the output under
 * `Temp/<workspace>/promotion/`, and promotion stays a separate explicit step.
 */

import { assert } from './util';
import { PEOPLE_ANIMATION_GROUP, type ResolvedVariant } from './variants';
import type { GlbReport } from './glb';
import type { Recipe } from './config';

type Vec3 = [number, number, number];

/** Minimal structural view of the generation report fields this module reads. */
export type EnvelopeReport = {
    blenderZup: { min: number[]; max: number[] };
    perComponent?: Record<string, { min: number[]; max: number[] }>;
    perClip: Array<{ name: string; sampledFrames: number[]; min: number[]; max: number[] }>;
};

export type ManifestContext = {
    variant: ResolvedVariant;
    reports: Record<string, GlbReport>;
    /** Blender Z-up animated envelope, or null when the generation report is absent. */
    envelope: EnvelopeReport | null;
};

/** Components that make up the modular person (combined is debug-only). */
export function modularComponents(variant: ResolvedVariant): string[] {
    return variant.components.filter((component) => component !== 'combined');
}

/**
 * Blender Z-up -> glTF Y-up (the same axis permutation build.ts uses for the
 * character-wide envelope): glTF = (x, z, -y). A rotated volume's AABB swaps the
 * y/z extents and negates the source y.
 */
function toGltfBounds(bounds: { min: number[]; max: number[] }): { min: Vec3; max: Vec3 } {
    const [minX, minY, minZ] = bounds.min;
    const [maxX, maxY, maxZ] = bounds.max;
    return {
        min: [Number(minX.toFixed(6)), Number(minZ.toFixed(6)), Number(-maxY.toFixed(6))],
        max: [Number(maxX.toFixed(6)), Number(maxZ.toFixed(6)), Number(-minY.toFixed(6))]
    };
}

function unionBounds(a: { min: Vec3; max: Vec3 }, b: { min: Vec3; max: Vec3 }): { min: Vec3; max: Vec3 } {
    const round = (value: number): number => Number(value.toFixed(6));
    return {
        min: [0, 1, 2].map((axis) => round(Math.min(a.min[axis], b.min[axis]))) as Vec3,
        max: [0, 1, 2].map((axis) => round(Math.max(a.max[axis], b.max[axis]))) as Vec3
    };
}

/**
 * Declared local bounds for one component manifest.
 *
 * The rule the review asked for: the animation envelope, not the rest bounds. The
 * Blender envelope is measured per *component* (T44 extends the retarget helper to
 * record per-part bounds), so the head manifest is not inflated by the sword or the
 * legs; the rest bounds are unioned in because the bind pose can be wider than every
 * sampled animated pose (A-pose arms). Missing per-component data fails loudly
 * instead of silently declaring rest bounds.
 */
export function componentBounds(context: ManifestContext, component: string): { min: Vec3; max: Vec3; source: string } {
    const report = context.reports[component];
    assert(report !== undefined, `no GLB report for component ${component}`);
    const rest = { min: report.worldBounds.min as Vec3, max: report.worldBounds.max as Vec3 };
    const perComponent = context.envelope?.perComponent?.[component];
    if (perComponent === undefined) {
        // The character-wide envelope is a conservative (too wide) fallback: it is
        // honest, just larger than needed. It is only used when an older generation
        // report is re-inspected; a T44 build always carries per-component bounds.
        assert(context.envelope !== null, `cannot declare animated bounds for ${component}: no generation envelope`);
        const envelope = toGltfBounds(context.envelope.blenderZup);
        return { ...unionBounds(rest, envelope), source: 'character-envelope-fallback' };
    }
    const envelope = toGltfBounds(perComponent);
    return { ...unionBounds(rest, envelope), source: 'component-envelope' };
}

/** `cinematic.person.<variant>` / `cinematic.person.<variant>-<component>`. */
export function assetId(variant: ResolvedVariant, component: string): string {
    return component === 'combined' ? `cinematic.person.${variant.id}` : `cinematic.person.${variant.id}-${component}`;
}

export function assemblyId(variant: ResolvedVariant): string {
    return `cinematic.person.${variant.id}`;
}

function componentLabel(component: string): string {
    switch (component) {
        case 'head':
            return 'Head';
        case 'body':
            return 'Body';
        case 'armour':
            return 'Armour';
        case 'sword':
            return 'Sword';
        default:
            return component;
    }
}

/**
 * Authored description per component. These strings are the catalog copy, so they
 * state exactly what the bytes contain (including the two known limitations that
 * the evidence cannot fix: MakeHuman card hair and no photorealism).
 */
function componentDescription(variant: ResolvedVariant, component: string): string {
    const prefix = variant.prefix;
    switch (component) {
        case 'head':
            return `${componentLabel(component)} component of the modular ${variant.displayName}: neck/head split with eyes, brows, lashes, teeth and hair (${prefix}_* nodes). Shares the person's 53-joint rig, identity root and coordinates, so it starts at the same clip and time as every other component. MakeHuman card hair and painted brows; no photorealism claim.`;
        case 'body':
            return `Headless body component of the modular ${variant.displayName}: body surface plus garment and boots (${prefix}_* nodes). Shares the person's 53-joint rig, identity root and coordinates. Start every component of this person on the shared animation group; the same clip index means the same pose in each file.`;
        case 'armour':
            return `Rigid armour component of the modular ${variant.displayName}: one mesh per plate piece, each weighted 1.0 to a single deform bone (${prefix}_Armour_* nodes). Shares the person's 53-joint rig, identity root and coordinates. Declared bounds are the animated envelope so cloth/plate sweeps stay inside them.`;
        case 'sword':
            return `Held arming sword of the modular ${variant.displayName}: blade + crossguard + leather grip + pommel as one mesh rigidly weighted 1.0 to the ${variant.recipe.sword?.handBone ?? 'hand_r'} bone (${prefix}_Sword). It animates with the hand for every clip, so it joins the same shared animation group; it is the prop the sword_idle clip was authored for, and its blade length is sized to the clip hand poses so the tip stays above the floor.`;
        default:
            return `${variant.displayName} ${component}`;
    }
}

/**
 * One `cinematic.asset/v1` library manifest. `controllable: false` is deliberate:
 * possession belongs to the assembly root, so a component loaded on its own cannot
 * become a second possessable entity by accident.
 */
export function assetManifest(context: ManifestContext, component: string): Record<string, unknown> {
    const { variant } = context;
    const bounds = componentBounds(context, component);
    const idleIndex = defaultClipIndex(variant);
    const materialNames = new Set<string>();
    for (const mesh of context.reports[component].meshes) {
        for (const primitive of mesh.primitives) {
            if (primitive.material !== null) materialNames.add(primitive.material);
        }
    }
    return {
        schema: 'cinematic.asset/v1',
        id: assetId(variant, component),
        name: `${variant.displayName} ${componentLabel(component)} (modular component)`,
        group: 'cinematic.people',
        description: componentDescription(variant, component),
        source: {
            uri: `assets/people/${variant.outputNames[component]}`,
            scene: 0,
            animation: {
                // `clip` is the glTF animation index. The pinned export order puts
                // idle first for every variant; the assembly group uses the same index.
                clip: idleIndex,
                autoplay: true,
                repeat: true
            }
        },
        bounds: { min: bounds.min, max: bounds.max },
        root: {
            transform: {
                translation: [0.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0]
            },
            controllable: false
        },
        provenance: assetProvenance(variant, [component])
    };
}

function defaultClipIndex(variant: ResolvedVariant): number {
    const index = variant.animation.clips.findIndex((clip) => clip.name === 'idle');
    assert(index >= 0, `${variant.id} clip list has no idle clip`);
    return index;
}

/**
 * Provenance block shared by every emitted manifest. `url` is the official CC0
 * project page for the animation source (Quaternius Universal Animation Library),
 * and the attribution names the human/model sources by pack.
 */
export function assetProvenance(variant: ResolvedVariant, components: string[]): Record<string, unknown> {
    const official = variant.animation.source.officialSource;
    assert(/^https:\/\//.test(official), `animation officialSource must be an https URL (got ${official})`);
    const authors = new Set<string>();
    for (const item of variant.recipe.assets.items) authors.add(item.sourceAuthor);
    const skinAuthor = variant.recipe.character.skin.sourceLicense.length > 0 ? (variant.recipe.character.skin as { sourceAuthor?: string }).sourceAuthor : undefined;
    if (skinAuthor !== undefined) authors.add(skinAuthor);
    for (const texture of Object.values(variant.recipe.assets.textureSources)) authors.add(texture.author);
    return {
        license: 'CC0-1.0',
        author: [...authors].sort().join('; '),
        url: official,
        attribution: `${variant.displayName} (${components.join(', ')}) by this repository's open-base character pipeline: MakeHuman/MPFB CC0 body, skin and system assets, CC0 garment/shoe packs, CC0 material scans, and Quaternius Universal Animation Library 1 Standard clips (CC0). Full source list: public/assets/people/ATTRIBUTION.md and provenance.json.`
    };
}

/**
 * One `cinematic.assembly/v1` definition. The root is the possessable entity and
 * the only controllable node; each component leaf joins the shared group.
 */
export function assemblyManifest(context: ManifestContext): Record<string, unknown> {
    const { variant } = context;
    const components = modularComponents(variant);
    const idleIndex = defaultClipIndex(variant);
    return {
        schema: 'cinematic.assembly/v1',
        id: assemblyId(variant),
        name: `${variant.displayName} (modular assembly)`,
        group: 'cinematic.people',
        description: `Modular assembly of the ${variant.displayName}: ${components.length} component GLBs (${components.join(', ')}) exported from one 53-joint armature, so their joint order and inverse bind matrices are identical. The assembly root is the possessable entity; the offline combined GLB is debug/reference only and is not part of this assembly.`,
        root: {
            transform: {
                translation: [0.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0]
            },
            controllable: true
        },
        animation_groups: {
            // One shared playback state: starting this group starts every component at
            // the idle clip index. `clip` is interpreted per source GLB, and every
            // component carries the identical ordered clip list by construction.
            [PEOPLE_ANIMATION_GROUP]: {
                clip: idleIndex,
                play: true,
                repeat: true,
                speed: 1.0,
                time: 0.0
            }
        },
        components: components.map((component) => ({
            name: component,
            asset: assetId(variant, component),
            // Identity placement: all component GLBs are authored in the same
            // coordinates on the same skeleton, so the assembly must not move them.
            transform: {
                translation: [0.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0]
            },
            animation_group: PEOPLE_ANIMATION_GROUP
        }))
    };
}

/**
 * Human-readable attribution for the promotion directory. Sources are read from the
 * resolved recipe (never typed in twice), so a variant that swaps a pack updates
 * this document automatically.
 *
 * T54: a public "Quality claim and limits" section is generated from the same reports
 * the manifests use (clearance probes, ground clamp, bounds sampling, texture caps and
 * the nail retouch). A promotion bundle is the artifact a reviewer sees without the
 * build evidence, so the numbers have to travel with it instead of living only in
 * `out/<variant>/generation-report.json`.
 */
export function attributionMarkdown(
    variants: ResolvedVariant[],
    lock: { artifacts: Array<{ id: string; license: string; provenance: string; url: string }> },
    contexts: ManifestContext[] = [],
    generationByVariant: Record<string, Record<string, unknown> | null> = {}
): string {
    const lines: string[] = [];
    lines.push('# People asset attribution');
    lines.push('');
    lines.push('Generated by `tools/character-authoring/build.ts` (T34 roster; T44/T50/T54/T64 corrections).');
    lines.push('Every mesh/texture source below is CC0-1.0; the pipeline output is released under the same terms.');
    lines.push('This file ships with the promotion bundle: installing the bundle installs it as `public/assets/people/ATTRIBUTION.md`.');
    lines.push('');
    lines.push('## People');
    lines.push('');
    for (const variant of variants) {
        const generation = generationByVariant[variant.id] ?? null;
        const measured = generation?.exportHeightM as number | undefined;
        lines.push(`### ${variant.displayName} (\`${variant.id}\`)`);
        lines.push('');
        lines.push(`- Height: recipe body ${variant.recipe.character.bodyHeightM.toFixed(2)} m; measured GLB total ${measured !== undefined ? `${measured.toFixed(4)} m` : '(see provenance.json)'} (hair/boot soles add a few centimetres).`);
        lines.push(`- Components: ${modularComponents(variant).join(', ')}; offline combined reference is debug-only.`);
        lines.push(`- Skin: ${variant.recipe.character.skin.sourceMhmat} (${variant.recipe.character.skin.sourceLicense}).`);
        for (const item of variant.recipe.assets.items) {
            lines.push(`- ${item.slot}: \`${item.relativePath}\` by ${item.sourceAuthor} (${item.sourceLicense}).`);
        }
        for (const [slot, source] of Object.entries(variant.recipe.assets.textureSources)) {
            const path = source.source === 'pack' ? source.relativePath : source.artifact;
            lines.push(`- texture ${slot}: \`${path}\` by ${source.author} (${source.license}).`);
        }
        if (variant.recipe.sword !== undefined && variant.recipe.sword !== null && variant.recipe.sword.enabled) {
            lines.push('- sword: procedural blade/guard/grip generated by this pipeline from the variant materials (no external mesh).');
        }
        lines.push('');
    }
    lines.push('## Animation');
    lines.push('');
    lines.push('Universal Animation Library 1 Standard by Quaternius — CC0-1.0.');
    lines.push('');
    const official = variants[0]?.animation.source.officialSource ?? '';
    const mirror = variants[0]?.animation.source.mirrorUrl ?? '';
    lines.push(`- Official project page: ${official}`);
    lines.push(`- Downloaded mirror (bytes pinned in \`assets.download.lock.json\`): ${mirror}`);
    lines.push('- The source is a 65-joint UE-style T-pose rig at 30 fps; clips are retargeted onto the 53-joint MPFB `game_engine` rig.');
    lines.push('- Hand-keyed library animation, not mocap.');
    lines.push('');
    lines.push(...qualityClaimSection(variants, contexts, generationByVariant));
    lines.push('## Materials');
    lines.push('');
    for (const artifact of lock.artifacts) {
        lines.push(`- \`${artifact.id}\` — ${artifact.license}; ${artifact.provenance}`);
        lines.push(`  - ${artifact.url}`);
    }
    lines.push('');
    return `${lines.join('\n')}\n`;
}

// Two producers write clearance rows: the static armour probe (`armour.clearance`)
// spells the counts `radialVerticesTested`/`radialVerticesWithClothOutside`, while the
// animated probe (`animationClearance.rest|worst`) spells them `tested`/`occluded`.
// Both describe the same 4 mm radial presence probe, so one formatter reads either.
type ClearanceRow = {
    occluded?: number;
    tested?: number;
    radialVerticesTested?: number;
    radialVerticesWithClothOutside?: number;
    occlusionAtPlateBorder?: number;
    occlusionOnPlateInterior?: number;
    occlusionDepthBinsInterior?: Record<string, number>;
};

function formatClearance(row: ClearanceRow | null | undefined): string {
    const tested = row?.tested ?? row?.radialVerticesTested;
    if (row === null || row === undefined || tested === undefined) return 'not measured';
    const occluded = row.occluded ?? row.radialVerticesWithClothOutside ?? 0;
    // The depth buckets are EXCLUSIVE (see the generator's `triage` string): `le2mm`
    // counts hits 1-2 mm proud of the plate face, and `le4mm` counts hits >2 mm proud —
    // that last bucket is the real interpenetration signal this section reports.
    const deep = row.occlusionDepthBinsInterior?.['le4mm'] ?? null;
    const parts = [
        `${occluded}/${tested} outer plate vertices have cloth within the 4 mm probe window`,
        `border ${row.occlusionAtPlateBorder ?? 0}`,
        `interior ${row.occlusionOnPlateInterior ?? 0}`
    ];
    if (deep !== null) parts.push(`interior deeper than 2 mm ${deep}`);
    return parts.join(' · ');
}

/** The public quality/limits section of `ATTRIBUTION.md`. */
function qualityClaimSection(
    variants: ResolvedVariant[],
    contexts: ManifestContext[],
    generationByVariant: Record<string, Record<string, unknown> | null>
): string[] {
    const lines: string[] = [];
    lines.push('## Quality claim and limits');
    lines.push('');
    lines.push('Delivered: three visibly distinct CC0 adults, each as head + body + armour component GLBs');
    lines.push('(plus a real held arming sword on the knight and the warden) on one 53-joint rig with the');
    lines.push('same retargeted Universal Animation Library clip list in every component, catalog-ready');
    lines.push('`cinematic.asset/v1` / `cinematic.assembly/v1` manifests with animated bounds, and the');
    lines.push('numbers below. **Photorealism is not claimed**: faces are stock MakeHuman geometry with');
    lines.push('painted brows, card-based hair and a flat skin diffuse (no pore normal map), and the clips');
    lines.push('are hand-keyed library animation, not mocap.');
    lines.push('');
    lines.push('| Person | measured height | body triangles | VRAM (all components) | embedded textures |');
    lines.push('|---|---|---|---|---|');
    for (const context of contexts) {
        const components = modularComponents(context.variant);
        let vram = 0;
        let embedded = 0;
        for (const component of components) {
            vram += context.reports[component].vramBytesUncompressed;
            embedded += context.reports[component].embeddedTextureBytes;
        }
        const generation = generationByVariant[context.variant.id] ?? null;
        const measured = generation?.exportHeightM as number | undefined;
        lines.push(
            `| ${context.variant.displayName} | ${measured !== undefined ? `${measured.toFixed(4)} m` : '—'} | ${context.reports.body.totals.triangles} | ${(vram / 1024 / 1024).toFixed(1)} MiB | ${(embedded / 1024 / 1024).toFixed(1)} MiB |`
        );
    }
    lines.push('');
    lines.push('VRAM is uncompressed RGBA8 plus one mip chain, summed over the components a modular');
    lines.push('person loads; the offline combined reference is not part of that sum.');
    lines.push('');
    lines.push('### Declared bounds');
    lines.push('');
    lines.push('Every component manifest declares `rest AABB ∪ animated envelope`. The envelope is');
    lines.push('measured on the shipped skinning at **every integer frame of every clip** (T54; the T44');
    lines.push('10-frame sample missed up to 8.6 mm of motion between samples), so a runtime that culls');
    lines.push('or frames by the declared box does not clip a swing. `provenance.json` records');
    lines.push('`containsAnimated: true` and the sample count per clip; the `cinematic.asset/v1` schema');
    lines.push('itself has no such field (core rejects unknown fields), so the flag lives in provenance.');
    lines.push('');
    lines.push('### Ground contact');
    lines.push('');
    const groundRows: string[] = [];
    for (const context of contexts) {
        const generation = generationByVariant[context.variant.id] ?? null;
        const clamp = (generation?.animation as { groundClamp?: { clips?: Array<{ name: string; meshMinZM: number; appliedLiftM: number; meshMinZAfterM: number | null }> } } | undefined)?.groundClamp;
        if (clamp?.clips === undefined) continue;
        for (const clip of clamp.clips) {
            // T64: four decimals of a millimetre. Two decimals turned the residual
            // 0.0741/0.0734 mm idle dips into "0.07", which the public claim repeated.
            groundRows.push(
                `- ${context.variant.displayName} \`${clip.name}\`: lowest mesh point before ${(clip.meshMinZM * 1000).toFixed(4)} mm, constant pelvis lift ${(clip.appliedLiftM * 1000).toFixed(4)} mm, lowest mesh point after ${clip.meshMinZAfterM === null ? '—' : `${(clip.meshMinZAfterM * 1000).toFixed(4)} mm`}`
            );
        }
    }
    if (groundRows.length > 0) {
        lines.push('Boot soles are measured on the shipped meshes, not on the foot bones: a pointed or');
        lines.push('rolled foot puts the sole below the bone contact point. Clips that dipped below the');
        lines.push('floor were lifted by one constant pelvis offset (never per frame), so the internal bob');
        lines.push('and the loop closure survive and the root stays unkeyed. The "after" value below is');
        lines.push('re-measured on the shipped combined GLB (imported scene, every frame), not on the');
        lines.push('authoring session; the in-memory value is in provenance as `meshMinZAfterInMemoryM`.');
        lines.push('');
        lines.push(...groundRows);
    } else {
        lines.push('Ground contact was not measured in this build.');
    }
    lines.push('');
    lines.push('### Armour clearance');
    lines.push('');
    lines.push('The probe casts 4 mm outward from every outer plate vertex and counts cloth hits; it is a');
    lines.push('*presence* probe, so plate rims graze by construction. Depth is bucketed and split by');
    lines.push('border/interior; `interior deeper than 2 mm` is the real interpenetration signal and is');
    lines.push('listed exactly. Animated numbers come from 4 sampled frames per clip and are a lower');
    lines.push('bound on the worst frame, not a full-frame proof.');
    lines.push('');
    for (const context of contexts) {
        const generation = generationByVariant[context.variant.id] ?? null;
        const armour = generation?.armour as { clearance?: ClearanceRow } | undefined;
        const animation = generation?.animationClearance as
            | { rest?: ClearanceRow; worst?: ClearanceRow; samples?: unknown[] }
            | undefined;
        // Rest fit: the animated probe's rest frame when present (identical pose to the
        // static probe but measured through the same code path), else the static one.
        lines.push(`- ${context.variant.displayName} rest fit: ${formatClearance(animation?.rest ?? armour?.clearance)}`);
        const sampled = Array.isArray(animation?.samples) ? ` (${animation.samples.length} frames)` : '';
        lines.push(`- ${context.variant.displayName} animated worst sampled frame${sampled}: ${formatClearance(animation?.worst)}`);
    }
    lines.push('');
    lines.push('### Nail retouch (warden only)');
    lines.push('');
    const retouchRows: string[] = [];
    for (const context of contexts) {
        const retouch = (generationByVariant[context.variant.id]?.textureRetouch ?? null) as
            | {
                  mode?: string;
                  mapId?: string;
                  faces?: number;
                  maskTexels?: number;
                  paleTexelsInMask?: number;
                  pixelsRetouched?: number;
                  pixelsTotal?: number;
                  textureSize?: number;
                  tint?: string;
                  tintRgb?: number[];
                  strength?: number;
                  afterMeanRgb?: number[] | null;
                  maskPath?: string;
                  maskPathScope?: string;
              }
            | null;
        if (retouch === null || retouch.mode !== 'nailMask') continue;
        const blend =
            retouch.strength === 1
                ? 'full replacement of the pale highlight'
                : `${Math.round((retouch.strength ?? 0) * 100)}% blend`;
        const mean =
            retouch.afterMeanRgb === null || retouch.afterMeanRgb === undefined
                ? 'mean not recorded'
                : `mean shipped texel RGB (${retouch.afterMeanRgb.join(', ')}) vs documented ${retouch.tint} (${(retouch.tintRgb ?? []).join(', ')}) in the 2K map; the body's declared 1K texture cap resamples it to about (110, 76, 59)`;
        retouchRows.push(
            `- ${context.variant.displayName}: ${retouch.faces} distal-finger faces rasterized into a UV mask of ${retouch.maskTexels} texels; ${retouch.paleTexelsInMask ?? retouch.pixelsRetouched} of ${retouch.pixelsTotal} texels in the ${retouch.textureSize}² ${retouch.mapId} map were retinted to ${retouch.tint} (${blend}); ${mean}. Palms, soles, the face and the rest of the hand island are outside the mask and untouched; the warden wears boots, so toenails are not retouched. Mask artifact: \`${retouch.maskPathScope ?? ''}${retouch.maskPath ?? ''}\`.`
        );
    }
    if (retouchRows.length > 0) {
        lines.push('The MakeHuman male skin paints long, pale nail beds that read as female nails at');
        lines.push('close distance. T64 restricts the correction to the distal finger bones (the T54');
        lines.push('toe half of the mask was inert boot-island paint; toenails are covered by boots).');
        lines.push('The T44 global luminance rule darkened 98,087 texels and was withdrawn. The tint is');
        lines.push('applied in the map\'s stored sRGB encoding, so the shipped texels match the documented');
        lines.push('hex instead of a linearised approximation (T54 shipped #3C2218 this way). The mask has');
        lines.push('no dilation: every changed texel lies inside a shipped skin-material face, and the');
        lines.push('changed set intersects no palm, sole or head/face skin face (verified against the body/head');
        lines.push('GLB UVs).');
        lines.push('');
        lines.push(...retouchRows);
    } else {
        lines.push('No nail retouch is applied by this build.');
    }
    lines.push('');
    lines.push('### Textures');
    lines.push('');
    const capRows: string[] = [];
    for (const context of contexts) {
        const caps = (context.variant.recipe.export.componentTextureSizes ?? {}) as Record<string, number>;
        const entries = Object.entries(caps).map(([component, size]) => `${component} ≤ ${size}px`);
        if (entries.length > 0) capRows.push(`- ${context.variant.displayName}: ${entries.join(', ')}`);
    }
    if (capRows.length > 0) {
        lines.push('Per-component texture caps keep the payload in real-time budget: a held sword does');
        lines.push('not need 1K steel/leather maps and the body skin does not need the head close-up');
        lines.push('resolution. The head keeps 2K because the head close-up is the hero shot, and the');
        lines.push('offline combined reference keeps full resolution.');
        lines.push('');
        lines.push(...capRows);
        lines.push('');
        // T64: the T54 review saw the reduction quoted as a vague "24–28%" range. These are
        // the exact per-person figures measured against the T50 uncapped component set
        // (177.67 → 133.67, 129.67 → 97.67, 156.00 → 112.00 MiB; combined excluded).
        lines.push('Against the T50 uncapped component set the reductions are 24.77% (Scarlet Knight),');
        lines.push('24.68% (Forest Ranger) and 28.21% (Harbour Warden).');
    }
    lines.push('');
    lines.push('### Not certified');
    lines.push('');
    lines.push('- Cloth simulation, strand hair, LODs, KTX2/GPU-compressed textures.');
    lines.push('- Zero armour interpenetration: the residual counts above are disclosed, not fixed.');
    lines.push('- Exact ground contact for every frame of the original source clips: the shipped clips are');
    lines.push('  ground-clamped as described above, which can raise a clip by a few millimetres.');
    lines.push('');
    return lines;
}

/**
 * Machine-readable provenance for the promotion directory: one row per person with
 * the measured height, the shipped component hashes and the catalog provenance block
 * that `cinematic.asset/v1` will carry.
 */
export function provenanceDocument(
    contexts: ManifestContext[],
    generationByVariant: Record<string, Record<string, unknown> | null>
): Record<string, unknown> {
    // Per-clip envelope sample counts are the evidence that the declared bounds are a
    // full-keyframe envelope and not the T44 10-frame sample.
    const samplesByVariant: Record<string, Array<{ name: string; sampled: number }>> = {};
    for (const context of contexts) {
        const generation = generationByVariant[context.variant.id] ?? null;
        const envelope = (generation?.animation as { envelope?: { perClip?: Array<{ name: string; sampledFrameCount?: number }> } } | undefined)?.envelope;
        samplesByVariant[context.variant.id] = (envelope?.perClip ?? []).map((clip) => ({
            name: clip.name,
            sampled: clip.sampledFrameCount ?? 0
        }));
    }
    const people = contexts.map((context) => {
        const { variant } = context;
        const generation = generationByVariant[variant.id] ?? null;
        const measured = generation?.exportHeightM as number | undefined;
        return {
            id: variant.id,
            displayName: variant.displayName,
            published: variant.published,
            prefix: variant.prefix,
            // `heightM` is the measured GLB total height; `declaredBodyHeightM` is the
            // recipe input. Reporting both is what makes the T40 1.8139 m finding
            // explicit instead of a rounded claim.
            heightM: measured ?? null,
            declaredBodyHeightM: variant.recipe.character.bodyHeightM,
            maxTotalHeightM: variant.recipe.character.maxTotalHeightM,
            animationGroup: PEOPLE_ANIMATION_GROUP,
            defaultClip: variant.animation.clips[defaultClipIndex(variant)]?.name ?? null,
            defaultClipIndex: defaultClipIndex(variant),
            components: Object.fromEntries(
                modularComponents(variant).map((component) => [
                    component,
                    {
                        uri: `assets/people/${variant.outputNames[component]}`,
                        bytes: context.reports[component].file.bytes,
                        sha256: context.reports[component].file.sha256,
                        structuralSha256: context.reports[component].structuralSha256,
                        vertices: context.reports[component].totals.vertices,
                        triangles: context.reports[component].totals.triangles,
                        bounds: componentBounds(context, component),
                        // T54: the declared box contains the animation by construction (it
                        // is rest ∪ every-frame envelope). The `cinematic.asset/v1` schema
                        // has no such field — core denies unknown fields — so the flag is
                        // recorded here, next to the bytes it describes.
                        containsAnimated: true,
                        embeddedTextureBytes: context.reports[component].embeddedTextureBytes,
                        vramBytesUncompressed: context.reports[component].vramBytesUncompressed
                    }
                ])
            ),
            boundsMethod: {
                containsAnimated: true,
                restPlusEnvelope: true,
                sampling: 'every integer frame of every clip at 30 fps',
                perClipSamples: samplesByVariant[variant.id] ?? null,
                note: 'Declared bounds are the union of the rest AABB and the animated envelope measured on the shipped skinning; `cinematic.asset/v1` cannot carry this flag because core rejects unknown fields.'
            },
            groundClamp: (generation?.animation as { groundClamp?: unknown } | undefined)?.groundClamp ?? null,
            // T64: re-measured on the shipped combined GLB (imported scene, every frame).
            // `groundClamp.clips[].meshMinZAfterM` is overwritten with this value, and the
            // in-memory value is kept as `meshMinZAfterInMemoryM`.
            shippedGround: (generation?.animation as { shippedGround?: unknown } | undefined)?.shippedGround ?? null,
            // T64: the retouch block is already install-agnostic — the Blender script
            // stores `maskPath` relative to the variant's `out/<variant>/` directory
            // (`maskPathScope`) instead of an absolute checkout path. Assert that
            // invariant here so a future writer cannot leak a host path into a SHIPPED
            // document; everything else in the block is numbers/globs/enums.
            retouch:
                generation?.textureRetouch === null || generation?.textureRetouch === undefined
                    ? null
                    : (() => {
                          const block = generation.textureRetouch as Record<string, unknown>;
                          const maskPath = block.maskPath;
                          if (typeof maskPath === 'string') {
                              assert(
                                  !maskPath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(maskPath),
                                  `retouch maskPath must be artifact-relative, got ${maskPath}`
                              );
                          }
                          return { ...block, maskPath: typeof maskPath === 'string' ? maskPath.split('\\').join('/') : null };
                      })(),
            textureCaps: variant.recipe.export.componentTextureSizes ?? null,
            vramBytesUncompressed: modularComponents(variant).reduce(
                (total, component) => total + context.reports[component].vramBytesUncompressed,
                0
            ),
            embeddedTextureBytes: modularComponents(variant).reduce(
                (total, component) => total + context.reports[component].embeddedTextureBytes,
                0
            ),
            provenance: assetProvenance(variant, modularComponents(variant)),
            sources: {
                skin: variant.recipe.character.skin,
                items: variant.recipe.assets.items,
                textures: variant.recipe.assets.textureSources,
                animation: variant.animation.source
            }
        };
    });
    return {
        schema: 'typecrate.cinematic.people.provenance/v4',
        generatedAt: new Date().toISOString(),
        note: 'Provenance for the animated people this document describes. It ships inside the promotion bundle and is install-agnostic: it names no install state and no absolute checkout path. `retouch.maskPath` is relative to the variant\'s `out/<variant>/` build directory (`retouch.maskPathScope`).',
        people
    };
}

/** Type guard used by build.ts to keep the recipe honest about what a sword needs. */
export function swordComponent(recipe: Recipe): boolean {
    return recipe.sword !== undefined && recipe.sword.enabled === true && recipe.components.sword !== undefined;
}
