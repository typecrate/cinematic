/**
 * Recipe + download-lock loading and path resolution.
 *
 * The tracked pipeline is intentionally data-driven: adding a garment, pack or
 * texture must be a recipe/lock change, never a code change. This module keeps
 * the stable IDs used by the exporter, inspector, browser harness and T24/T25
 * armour contract in one place.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_ROOT, assert, readJson, sha256Text } from './util';

export const RECIPE_PATH = join(TOOL_ROOT, 'recipe/character.recipe.json');
export const LOCK_PATH = join(TOOL_ROOT, 'recipe/assets.download.lock.json');

export type Recipe = {
    schema: string;
    recipeId: string;
    displayName: string;
    /**
     * Stable node/material name stem for this character (T34). Every variant owns
     * one (`KnightBase`, `Ranger`, `Warden`) so components from different people
     * can never collide in one assembly.
     */
    prefix?: string;
    variantId?: string;
    character: {
        bodyHeightM: number;
        maxTotalHeightM: number;
        sex?: string;
        ageBand?: string;
        macros: Record<string, unknown>;
        rig: { name: string; expectedJoints: number; jointNames: string[] };
        skin: { sourceMhmat: string; roughness: number; sourceLicense: string; sourcePage: string };
    };
    assets: {
        sources: Record<string, { packId: string; archive: string; license: string; provenance: string }>;
        textureSources: Record<string, TextureSource>;
        items: AssetItem[];
    };
    /** Data-driven offline texture pipeline (T34): map id -> processing rule. */
    texturePipeline?: Record<string, TextureRule>;
    /** T54: geometry-masked retouches (currently the warden's nail beds). */
    textureRetouch?: { nails?: NailRetouch };
    garments: Record<string, Record<string, unknown>>;
    hair: Record<string, unknown>;
    teeth: Record<string, unknown>;
    materials: Record<string, MaterialDefinition>;
    split: { neckCutZ: number; method: string };
    components: Record<string, { nodes: string[]; description: string }>;
    nodeMaterials?: Record<string, string>;
    export: Record<string, unknown>;
    armourInterface?: Record<string, unknown>;
    quality: Record<string, unknown>;
    // T25 additions. `componentMaterials` lists every material an armour mesh may
    // use (plate steel + solidified rim + rivet/bead + leather strap); the base
    // components keep the stricter one-material-per-node `nodeMaterials` contract.
    componentMaterials?: Record<string, string[]>;
    armourNodes?: { prefix: string; builderPrefix: string; count: number };
    armour?: {
        enabled: boolean;
        module: string;
        config: Record<string, unknown>;
        materials: Record<string, string>;
        fitProxy: string[];
        notes?: string[];
    };
    // T44 sword prop. The prop is a real skinned component: one mesh rigidly
    // weighted 1.0 to a hand bone, exported with the same 53-joint armature and the
    // same clip list as every other component, so a synchronised animation group
    // moves the hand and the sword together. `materials` values are keys of
    // `recipe.materials` (resolved to material names at generation time), matching
    // the armour module's contract.
    sword?: {
        enabled: boolean;
        handBone: string;
        nodeName: string;
        style?: string;
        dimensions: Record<string, number>;
        pose: Record<string, number>;
        materials: Record<string, string>;
        notes?: string[];
    };
    // Pinned generated-node contract for the sword component (mirrors armourNodes).
    swordNodes?: { prefix: string; count: number };
    [key: string]: unknown;
};

export type TextureSource =
    | { source: 'pack'; pack: string; relativePath: string; license: string; author: string }
    | { source: 'artifact'; artifact: string; license: string; author: string };

/**
 * One offline texture step. `source` picks where the bytes come from (a resolved
 * texture source key); `mode` is the processing rule implemented by
 * scripts/generate_character.py. Keeping this as data is what lets a variant swap
 * hair tint, garment tint or a whole material family without touching Python.
 */
export type TextureRule = {
    mode:
        | 'source'
        | 'tint'
        | 'nonColor'
        | 'constantOrm'
        | 'roughnessOrm'
        | 'aoOrm'
        | 'steelOrm'
        | 'scaledColor'
        | 'generatedFringe'
        | 'alias';
    source?: string;
    /** Size in pixels; `source` mode ignores it and embeds the original bytes. */
    size?: number;
    tint?: string | null;
    fillBackground?: boolean;
    /** `scaledColor`/`alias` source map id and factor. */
    from?: string;
    factor?: number;
    /** `steelOrm` texture-source keys for the two grayscale inputs. */
    roughnessSource?: string;
    metalnessSource?: string;
    roughness?: number;
    lift?: number;
    format?: 'png' | 'jpeg';
    quality?: number;
    /** Color space for an embedded `source` map (normal/ORM maps are Non-Color). */
    colorspace?: 'sRGB' | 'Non-Color';
    /**
     * T44: force the diffuse alpha to 1. MakeHuman card-hair textures (short01/02) are
     * strand-alpha masks; with glTF BLEND the crown renders see-through and the scalp
     * shows. For a solid short haircut the honest fix is to ship it opaque.
     */
    alpha?: 'opaque';
};

/**
 * T54: geometry-masked skin retouch. The T44 version was a pure luminance rule and
 * darkened whole hand/palm/foot islands (98,087 px), so it was retired: a retouch must
 * name the faces it may touch. `scripts/generate_character.py` rasterizes the UV
 * triangles of the selected faces into a mask and only blends painted-pale texels
 * INSIDE that mask.
 *
 * T64: only distal FINGER bones are selectable. The T54 mask also selected `ball_*`
 * toe faces, but the warden wears boot toe caps, the exported skin has no `ball_*`
 * faces, and those 1,211 texels were inert boot-island paint. Toenails are covered by
 * boots and are not retouched.
 */
export type NailRetouch = {
    enabled: boolean;
    /** Texture map id the retouch rewrites (must exist in `texturePipeline`). */
    map: string;
    /** Square working size of the map; the retouch is applied at this resolution. */
    textureSize?: number;
    tint: string;
    /**
     * 0..1 blend toward `tint`, applied in the map's stored sRGB encoding (Blender's
     * `Image.pixels` are sRGB-encoded bytes and `save_pixels` writes them back encoded,
     * so both operands must stay encoded). `1.0` replaces the pale highlight exactly.
     */
    strength: number;
    /** Luminance above which a masked texel counts as a painted nail highlight. */
    luminanceThreshold: number;
    /** Mask dilation in texels (covers antialiasing seams). */
    dilateTexels?: number;
    /** Minimum vertex weight to a nail bone for a face to qualify. */
    minWeight?: number;
    /** Distal finger bone globs, e.g. `*_03_*`. Toes are intentionally excluded. */
    bonePatterns: string[];
    notes?: string[];
};

export type AssetItem = {
    slot: string;
    component: 'head' | 'body';
    nodeName: string;
    sourcePack: string;
    relativePath: string;
    assetType: string;
    sourceAuthor: string;
    sourceLicense: string;
    subdivLevels: number;
    notes?: string[];
};

export type MaterialDefinition = {
    materialName: string;
    kind: string;
    baseColorMap?: string | null;
    baseColorTint?: string | null;
    normalMap?: string | null;
    ormMap?: string | null;
    roughness: number;
    metallic: number;
    alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
    textureSize: number;
    uvTileM?: number;
    notes?: string[];
};

export type LockArtifact = {
    id: string;
    kind: 'tar.xz' | 'zip' | 'image' | 'sidecar' | 'zip-member' | 'glb';
    filename: string;
    url: string;
    bytes: number;
    sha256: string;
    publishedMd5?: string | null;
    license: string;
    provenance: string;
    seeds?: string[];
    archiveId?: string;
    member?: string;
    httpHeaders?: Record<string, string>;
    extract?: { into: string; expectedTopLevel: string };
};

export type DownloadLock = {
    schema: string;
    lockId: string;
    approvedHosts: string[];
    artifacts: LockArtifact[];
    excluded?: Array<{ id: string; reason: string }>;
    [key: string]: unknown;
};

export type ResolvedInputs = {
    recipePath: string;
    lockPath: string;
    recipe: Recipe;
    lock: DownloadLock;
    workspace: string;
    cacheRoot: string;
    outDir: string;
    texturesDir: string;
    rendersDir: string;
    evidenceDir: string;
    userResources: string;
    mpfbData: string;
    downloads: string;
    extracted: string;
    artifacts: Record<string, string>;
    assets: Record<string, string>;
    textures: Record<string, string>;
    blender: string;
    mpfbDataRoot: string;
};

export function compareRecipeAndLock(recipePath = RECIPE_PATH, lockPath = LOCK_PATH): { recipe: Recipe; lock: DownloadLock } {
    const recipe = readJson<Recipe>(recipePath);
    const lock = readJson<DownloadLock>(lockPath);
    validateRecipe(recipe);
    validateLock(lock);
    return { recipe, lock };
}

/**
 * Structural validation for the recipe. These checks are cheap and catch the
 * mistakes that would otherwise only surface as a confusing Blender traceback
 * (missing component node, wrong joint count, alpha policy drift, etc.).
 *
 * T34: the same validator runs on every *resolved* variant, so `prefix` is an
 * argument rather than a hardcoded `KnightBase`. Armour is optional (the forest
 * ranger ships no plate); head/body/combined are not.
 */
export function validateRecipe(recipe: Recipe, prefix = recipe.prefix ?? 'KnightBase'): void {
    assert(/typecrate\.character-authoring\.recipe\/v[12]$/.test(recipe.schema), `unexpected recipe schema: ${recipe.schema}`);
    assert(recipe.recipeId.length > 0, 'recipeId is required');
    assert(recipe.character.bodyHeightM > 1.5 && recipe.character.bodyHeightM < 1.9, 'bodyHeightM outside human range');
    assert(recipe.character.rig.expectedJoints === 53, 'this recipe is pinned to the 53-joint game_engine rig');
    assert(recipe.character.rig.jointNames.length === 53, 'jointNames must contain exactly 53 entries');
    assert(new Set(recipe.character.rig.jointNames).size === 53, 'jointNames contains duplicates');
    // The neck cut is anatomical, so it scales with the character: 0.80-0.92 of
    // body height keeps it at the neck for both the 1.66 m ranger and the 1.8 m
    // warden instead of pinning the T26 knight's absolute 1.47 m.
    const cutRatio = recipe.split.neckCutZ / recipe.character.bodyHeightM;
    assert(cutRatio > 0.8 && cutRatio < 0.92, `neckCutZ ratio ${cutRatio.toFixed(3)} is not at the neck`);
    assert(recipe.components.combined.nodes.length > 0, 'combined component has no meshes');
    assert(recipe.components.head.nodes.length > 0, 'head component has no meshes');
    assert(recipe.components.body.nodes.length > 0, 'body component has no meshes');
    const hasArmour = recipe.components.armour !== undefined;
    // T44: the sword is an optional fourth component. It is a real mesh component
    // (one generated node) and participates in the same exact partition as
    // head/body/armour, so combined == head + body [+ armour] [+ sword] stays a
    // structural claim rather than a visual one.
    const hasSword = recipe.components.sword !== undefined;
    const baseComponents = ['head', 'body', ...(hasArmour ? ['armour'] : []), ...(hasSword ? ['sword'] : [])];

    // The four final files must partition one another exactly: the combined actor
    // is head + body (+ armour), and no mesh may appear in two components. This is
    // what makes "component union == combined" a structural, not visual, claim.
    const combined = new Set(recipe.components.combined.nodes);
    const parts = Object.fromEntries(baseComponents.map((name) => [name, new Set(recipe.components[name].nodes)])) as Record<string, Set<string>>;
    for (const name of combined) {
        const owners = baseComponents.filter((component) => parts[component].has(name)).length;
        assert(owners === 1, `combined node ${name} belongs to ${owners} components`);
    }
    for (const [component, names] of Object.entries(parts)) {
        for (const name of names) assert(combined.has(name), `${component} node ${name} is absent from combined`);
        for (const name of names) assert(name.startsWith(`${prefix}_`), `${component} node ${name} lacks prefix ${prefix}_`);
    }
    assert(
        combined.size === Object.values(parts).reduce((total, names) => total + names.size, 0),
        'head+body+armour node counts do not add up to combined'
    );

    // Armour nodes are generated by T24, so the recipe pins their exact stable
    // names (no wildcard) and the prefix used by the adapter rename.
    const armourNodes = recipe.armourNodes;
    if (hasArmour) {
        assert(armourNodes !== undefined, 'armourNodes is required when an armour component exists');
        assert(recipe.components.armour.nodes.length > 0, 'armour component has no meshes');
        assert(armourNodes.count === recipe.components.armour.nodes.length, `armourNodes.count ${armourNodes.count} != ${recipe.components.armour.nodes.length}`);
        for (const name of recipe.components.armour.nodes) assert(name.startsWith(armourNodes.prefix), `armour node ${name} lacks prefix ${armourNodes.prefix}`);
    } else {
        assert(recipe.armour === null || recipe.armour === undefined, 'recipe declares armour config but no armour component');
    }

    // T44 sword contract: exactly the pinned generated node(s), each prefixed, and
    // only when both the component and the `sword` config exist.
    const swordNodes = recipe.swordNodes;
    if (hasSword) {
        assert(recipe.sword !== undefined && recipe.sword.enabled, 'sword component requires an enabled sword config');
        assert(swordNodes !== undefined, 'swordNodes is required when a sword component exists');
        assert(recipe.components.sword.nodes.length > 0, 'sword component has no meshes');
        assert(swordNodes.count === recipe.components.sword.nodes.length, `swordNodes.count ${swordNodes.count} != ${recipe.components.sword.nodes.length}`);
        for (const name of recipe.components.sword.nodes) assert(name.startsWith(swordNodes.prefix), `sword node ${name} lacks prefix ${swordNodes.prefix}`);
        const swordMaterials = recipe.componentMaterials?.sword;
        assert(swordMaterials !== undefined && swordMaterials.length > 0, 'componentMaterials.sword is required');
        for (const materialName of swordMaterials) {
            assert(
                Object.values(recipe.materials).some((material) => material.materialName === materialName),
                `componentMaterials.sword references unknown material ${materialName}`
            );
        }
        for (const [slot, materialKey] of Object.entries(recipe.sword.materials)) {
            const material = recipe.materials[materialKey];
            assert(material !== undefined, `sword material slot ${slot} references unknown material key ${materialKey}`);
            assert(swordMaterials.includes(material.materialName), `sword material ${material.materialName} is not in componentMaterials.sword`);
        }
        assert(/^[A-Za-z0-9._-]+$/.test(recipe.sword.handBone), `sword handBone ${recipe.sword.handBone} is not a bone name`);
        assert(recipe.character.rig.jointNames.includes(recipe.sword.handBone), `sword handBone ${recipe.sword.handBone} is not a rig joint`);
    } else {
        assert(recipe.sword === undefined || recipe.sword === null || recipe.sword.enabled === false, 'recipe declares a sword config but no sword component');
    }

    const nodeMaterials = recipe.nodeMaterials;
    assert(nodeMaterials !== undefined, 'nodeMaterials is required');
    for (const component of ['head', 'body']) {
        for (const name of recipe.components[component].nodes) {
            assert(nodeMaterials[name] !== undefined, `base node ${name} has no nodeMaterials entry`);
            assert(
                Object.values(recipe.materials).some((material) => material.materialName === nodeMaterials[name]),
                `node ${name} points at unknown material ${nodeMaterials[name]}`
            );
        }
    }
    // Armour meshes carry 1-2 primitives (plate + dark solidified rim), so they use
    // an allow-list instead of the one-material-per-node rule.
    if (hasArmour) {
        const armourMaterials = recipe.componentMaterials?.armour;
        assert(armourMaterials !== undefined && armourMaterials.length > 0, 'componentMaterials.armour is required');
        for (const materialName of armourMaterials) {
            assert(
                Object.values(recipe.materials).some((material) => material.materialName === materialName),
                `componentMaterials.armour references unknown material ${materialName}`
            );
        }
        for (const materialName of Object.values(recipe.armour?.materials ?? {})) {
            assert(armourMaterials.includes(materialName), `armour material ${materialName} is not in componentMaterials.armour`);
        }
    }

    // Every asset item must map onto its declared component and stable node.
    const itemNames = new Set(recipe.assets.items.map((item) => item.nodeName));
    for (const item of recipe.assets.items) {
        assert(item.nodeName.startsWith(`${prefix}_`), `unstable node name: ${item.nodeName}`);
        assert(
            recipe.components[item.component].nodes.includes(item.nodeName),
            `${item.nodeName} is not in the ${item.component} component`
        );
        assert(item.sourceLicense.includes('CC0'), `${item.nodeName} is not CC0: ${item.sourceLicense}`);
    }
    assert(recipe.assets.items.length === itemNames.size, 'duplicate asset node names');
    // Every declared mesh node must be produced by either an asset item, the
    // generated skirt/fringe or the head/body split; an unmatched node would only
    // fail later inside Blender with a confusing message.
    const generated = new Set(['Head', 'Body', 'Skirt', 'Fringe', 'Sword']);
    for (const component of ['head', 'body']) {
        for (const name of recipe.components[component].nodes) {
            if (itemNames.has(name)) continue;
            const short = name.slice(prefix.length + 1);
            assert(generated.has(short), `mesh node ${name} has no asset item and is not generated`);
        }
    }

    // Alpha policy is a T21 workaround promoted into a rule: only hair, fringe and
    // eyelashes may be transparent. T44 allows OPAQUE hair as well, because a card-hair
    // texture with sparse strand alpha renders a see-through crown on the short male
    // haircut; the choice is data (`texturePipeline.hairDiffuse.alpha: "opaque"`), never
    // implicit.
    for (const [key, material] of Object.entries(recipe.materials)) {
        assert(material.materialName.startsWith(`${prefix}_`), `unstable material name: ${material.materialName}`);
        const transparentCapable = key === 'hair' || key === 'fringe' || key === 'eyelashes';
        const allowed = transparentCapable ? ['BLEND', 'OPAQUE'] : ['OPAQUE'];
        assert(
            allowed.includes(material.alphaMode),
            `alpha policy violation for ${key}: ${material.alphaMode} (allowed: ${allowed.join(', ')})`
        );
        assert(material.textureSize >= 256 && material.textureSize <= 2048, `texture size out of budget: ${key}`);
    }

    for (const [mapId, source] of Object.entries(recipe.assets.textureSources)) {
        assert(mapId.length > 0, 'empty texture source key');
        if (source.source === 'pack') assert(source.relativePath.length > 0, `texture ${mapId} has no path`);
        if (source.source === 'artifact') assert(source.artifact.length > 0, `texture ${mapId} has no artifact`);
    }

    // T34 offline texture pipeline. Every material map reference must resolve to a
    // pipeline rule, and every rule must resolve to a declared texture source, so
    // a variant cannot ship a material whose map was never generated.
    const pipeline = recipe.texturePipeline;
    if (pipeline !== undefined) {
        const modes = new Set([
            'source',
            'tint',
            'nonColor',
            'constantOrm',
            'roughnessOrm',
            'aoOrm',
            'steelOrm',
            'scaledColor',
            'generatedFringe',
            'alias'
        ]);
        const textureSources = recipe.assets.textureSources;
        for (const [mapId, rule] of Object.entries(pipeline)) {
            assert(modes.has(rule.mode), `texture ${mapId} uses unknown mode ${rule.mode}`);
            if (rule.mode === 'constantOrm' || rule.mode === 'aoOrm') assert(typeof rule.roughness === 'number', `texture ${mapId} needs roughness`);
            if (rule.mode === 'generatedFringe') assert(typeof rule.tint === 'string', `texture ${mapId} needs a tint`);
            if (rule.mode === 'scaledColor' || rule.mode === 'alias') {
                assert(rule.from !== undefined && pipeline[rule.from] !== undefined, `texture ${mapId} needs a pipeline 'from'`);
            }
            if (rule.mode === 'steelOrm') {
                assert(
                    rule.roughnessSource !== undefined && textureSources[rule.roughnessSource] !== undefined,
                    `texture ${mapId} references unknown roughnessSource ${rule.roughnessSource}`
                );
                assert(
                    rule.metalnessSource !== undefined && textureSources[rule.metalnessSource] !== undefined,
                    `texture ${mapId} references unknown metalnessSource ${rule.metalnessSource}`
                );
            }
            if (rule.mode === 'tint' || rule.mode === 'nonColor' || rule.mode === 'roughnessOrm' || rule.mode === 'aoOrm') {
                assert(rule.source !== undefined && textureSources[rule.source] !== undefined, `texture ${mapId} references unknown texture source ${rule.source}`);
            }
            if (rule.mode === 'source') {
                assert(rule.source !== undefined && textureSources[rule.source] !== undefined, `texture ${mapId} references unknown texture source ${rule.source}`);
            }
        }
        for (const material of Object.values(recipe.materials)) {
            for (const key of ['baseColorMap', 'normalMap', 'ormMap'] as const) {
                const mapId = material[key];
                if (mapId === null || mapId === undefined) continue;
                assert(pipeline[mapId] !== undefined, `material ${material.materialName} references ${mapId} missing from texturePipeline`);
            }
        }
    }

    // T54 nail retouch: a retouch must name the map it rewrites and the faces it may
    // touch. A tint without a bone selection is exactly the T44 global-tint bug, so it
    // is rejected here instead of shipping as a mislabelled "nail fix".
    const nails = recipe.textureRetouch?.nails;
    if (nails !== undefined && nails.enabled) {
        assert(pipeline?.[nails.map] !== undefined, `nail retouch references map ${nails.map} missing from texturePipeline`);
        assert(typeof nails.tint === 'string' && /^#[0-9A-Fa-f]{6}$/.test(nails.tint), 'nail retouch needs a #RRGGBB tint');
        assert(nails.strength > 0 && nails.strength <= 1, 'nail retouch needs a 0..1 strength');
        assert(
            nails.luminanceThreshold > 0 && nails.luminanceThreshold < 1,
            'nail retouch needs a 0..1 luminanceThreshold'
        );
        assert(nails.bonePatterns.length > 0, 'nail retouch needs at least one distal bone pattern');
        assert(
            nails.bonePatterns.every((pattern) => pattern.length > 0),
            'nail retouch has an empty distal bone pattern'
        );
    }

    // T54 per-component texture caps. Only components that exist may be capped, and a
    // cap must be a power of two that is a real reduction (a cap larger than the
    // authoring size would silently do nothing while claiming a saving).
    const caps = recipe.export.componentTextureSizes;
    if (caps !== undefined) {
        assert(typeof caps === 'object' && caps !== null, 'export.componentTextureSizes must be an object');
        for (const [component, size] of Object.entries(caps as Record<string, unknown>)) {
            assert(recipe.components[component] !== undefined, `texture cap for unknown component ${component}`);
            assert(typeof size === 'number', `texture cap for ${component} is not a number`);
            const pixels = size as number;
            assert(pixels >= 256 && pixels <= 2048, `texture cap for ${component} is outside 256..2048`);
            assert((pixels & (pixels - 1)) === 0, `texture cap for ${component} is not a power of two`);
        }
    }
}

export function validateLock(lock: DownloadLock): void {
    assert(lock.schema === 'typecrate.character-authoring.downloads/v1', `unexpected lock schema: ${lock.schema}`);
    assert(lock.approvedHosts.length > 0, 'approvedHosts is required');
    const ids = new Set<string>();
    for (const artifact of lock.artifacts) {
        assert(!ids.has(artifact.id), `duplicate artifact id: ${artifact.id}`);
        ids.add(artifact.id);
        assert(artifact.id.length > 0, 'artifact id is required');
        assert(artifact.filename.length > 0, `artifact ${artifact.id} has no filename`);
        assert(artifact.bytes > 0, `artifact ${artifact.id} has no byte count`);
        assert(/^[0-9a-f]{64}$/.test(artifact.sha256), `artifact ${artifact.id} has a malformed sha256`);
        assert(artifact.license.length > 0, `artifact ${artifact.id} has no license`);
        assert(artifact.provenance.length > 0, `artifact ${artifact.id} has no provenance`);
        assert(artifact.url.startsWith('https://'), `artifact ${artifact.id} is not HTTPS`);
        if (artifact.kind === 'zip-member') {
            assert(artifact.archiveId !== undefined, `zip-member ${artifact.id} has no archiveId`);
            assert(artifact.member !== undefined, `zip-member ${artifact.id} has no member`);
        }
    }
    for (const artifact of lock.artifacts) {
        if (artifact.kind === 'zip-member') {
            const archiveId = artifact.archiveId;
            assert(archiveId !== undefined, `zip-member ${artifact.id} has no archiveId`);
            assert(ids.has(archiveId), `zip-member ${artifact.id} references missing archive ${archiveId}`);
        }
    }
}

export function sha256Recipe(recipePath = RECIPE_PATH): string {
    return sha256Text(JSON.stringify(readJson(recipePath)));
}

export function sha256Lock(lockPath = LOCK_PATH): string {
    return sha256Text(JSON.stringify(readJson(lockPath)));
}

export function artifactById(lock: DownloadLock, id: string): LockArtifact {
    const artifact = lock.artifacts.find((candidate) => candidate.id === id);
    assert(artifact !== undefined, `download lock is missing artifact ${id}`);
    return artifact;
}

export function artifactPath(cacheRoot: string, artifact: LockArtifact): string {
    if (artifact.kind === 'zip-member') return join(cacheRoot, 'downloads', 'materials', artifact.filename);
    return join(cacheRoot, 'downloads', artifact.filename);
}

export function extractionPath(cacheRoot: string, artifact: LockArtifact): string {
    return join(cacheRoot, 'extracted', artifact.id);
}

export function packExtractionPath(cacheRoot: string, artifactId: string): string {
    return join(cacheRoot, 'extracted', artifactId);
}

/**
 * Resolve every path the Blender authoring script needs. Asset paths are derived
 * from the recipe, never hard-coded inside Python, so T24/T25 can add armour
 * materials without duplicating cache logic.
 */
export function resolveInputs(
    recipe: Recipe,
    lock: DownloadLock,
    workspace: string,
    cacheRoot: string,
    blender: string,
    userResources: string
): ResolvedInputs {
    const outDir = join(workspace, 'out');
    const texturesDir = join(outDir, 'textures');
    const rendersDir = join(workspace, 'renders');
    const evidenceDir = join(workspace, 'evidence');
    const downloads = join(cacheRoot, 'downloads');
    const extracted = join(cacheRoot, 'extracted');
    const mpfbData = join(userResources, 'extensions', '.user', 'user_default', 'mpfb', 'data');

    const artifacts: Record<string, string> = {};
    for (const artifact of lock.artifacts) artifacts[artifact.id] = artifactPath(cacheRoot, artifact);

    const assets: Record<string, string> = {};
    for (const item of recipe.assets.items) {
        const source = recipe.assets.sources[item.sourcePack];
        assert(source !== undefined, `asset ${item.nodeName} references unknown pack ${item.sourcePack}`);
        const base =
            item.sourcePack === 'makehumanSystem'
                ? mpfbData
                : packExtractionPath(cacheRoot, artifactById(lock, source.packId).id);
        assets[item.slot] = join(base, item.relativePath);
        assert(assets[item.slot].length > 0, `resolved empty path for ${item.slot}`);
    }
    // Skin is not an asset item because it is a .mhmat over the basemesh, not a
    // child mesh. `sourcePack` selects the pack root: the knight/ranger skins live
    // in skins01, the warden's weathered male skin is a MakeHuman system asset.
    const skinPack = (recipe.character.skin as { sourcePack?: string }).sourcePack ?? 'skins01';
    const skinRoot = skinPack === 'makehumanSystem' ? mpfbData : packExtractionPath(cacheRoot, artifactById(lock, skinPack).id);
    assets.skin = join(skinRoot, recipe.character.skin.sourceMhmat);

    const textures: Record<string, string> = {};
    for (const [mapId, source] of Object.entries(recipe.assets.textureSources)) {
        if (source.source === 'artifact') {
            textures[mapId] = artifacts[source.artifact];
        } else {
            const packId = recipe.assets.sources[source.pack]?.packId;
            assert(packId !== undefined, `texture ${mapId} references unknown pack ${source.pack}`);
            const base =
                source.pack === 'makehumanSystem'
                    ? mpfbData
                    : packExtractionPath(cacheRoot, artifactById(lock, packId).id);
            textures[mapId] = join(base, source.relativePath);
        }
    }

    return {
        recipePath: RECIPE_PATH,
        lockPath: LOCK_PATH,
        recipe,
        lock,
        workspace,
        cacheRoot,
        outDir,
        texturesDir,
        rendersDir,
        evidenceDir,
        userResources,
        mpfbData,
        downloads,
        extracted,
        artifacts,
        assets,
        textures,
        blender,
        mpfbDataRoot: mpfbData
    };
}

export function assertResolvedInputsExist(inputs: ResolvedInputs): void {
    for (const [slot, path] of Object.entries(inputs.assets)) {
        assert(existsSync(path), `missing asset ${slot}: ${path}`);
    }
    for (const [mapId, path] of Object.entries(inputs.textures)) {
        assert(existsSync(path), `missing texture ${mapId}: ${path}`);
    }
}
