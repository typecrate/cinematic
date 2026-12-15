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
    character: {
        bodyHeightM: number;
        maxTotalHeightM: number;
        macros: Record<string, unknown>;
        rig: { name: string; expectedJoints: number; jointNames: string[] };
        skin: { sourceMhmat: string; roughness: number; sourceLicense: string; sourcePage: string };
    };
    assets: {
        sources: Record<string, { packId: string; archive: string; license: string; provenance: string }>;
        textureSources: Record<string, TextureSource>;
        items: AssetItem[];
    };
    garments: Record<string, Record<string, unknown>>;
    hair: Record<string, unknown>;
    teeth: Record<string, unknown>;
    materials: Record<string, MaterialDefinition>;
    split: { neckCutZ: number; method: string };
    components: Record<string, { nodes: string[]; description: string }>;
    nodeMaterials?: Record<string, string>;
    export: Record<string, unknown>;
    armourInterface: Record<string, unknown>;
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
    [key: string]: unknown;
};

export type TextureSource =
    | { source: 'pack'; pack: string; relativePath: string; license: string; author: string }
    | { source: 'artifact'; artifact: string; license: string; author: string };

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
    kind: 'tar.xz' | 'zip' | 'image' | 'sidecar' | 'zip-member';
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
 */
export function validateRecipe(recipe: Recipe): void {
    assert(recipe.schema === 'typecrate.character-authoring.recipe/v1', `unexpected recipe schema: ${recipe.schema}`);
    assert(recipe.recipeId.length > 0, 'recipeId is required');
    assert(recipe.character.bodyHeightM > 1.5 && recipe.character.bodyHeightM < 1.9, 'bodyHeightM outside human range');
    assert(recipe.character.rig.expectedJoints === 53, 'this recipe is pinned to the 53-joint game_engine rig');
    assert(recipe.character.rig.jointNames.length === 53, 'jointNames must contain exactly 53 entries');
    assert(new Set(recipe.character.rig.jointNames).size === 53, 'jointNames contains duplicates');
    assert(recipe.split.neckCutZ > 1.45 && recipe.split.neckCutZ < 1.6, 'neckCutZ must sit at the neck');
    assert(recipe.components.combined.nodes.length > 0, 'combined component has no meshes');
    assert(recipe.components.head.nodes.length > 0, 'head component has no meshes');
    assert(recipe.components.body.nodes.length > 0, 'body component has no meshes');
    assert(recipe.components.armour.nodes.length > 0, 'armour component has no meshes');

    // The four final files must partition one another exactly: the combined actor
    // is head + body + armour, and no mesh may appear in two components. This is
    // what makes "component union == combined" a structural, not visual, claim.
    const combined = new Set(recipe.components.combined.nodes);
    const head = new Set(recipe.components.head.nodes);
    const body = new Set(recipe.components.body.nodes);
    const armour = new Set(recipe.components.armour.nodes);
    for (const name of combined) {
        const owners = [head.has(name), body.has(name), armour.has(name)].filter(Boolean).length;
        assert(owners === 1, `combined node ${name} belongs to ${owners} components`);
    }
    for (const [component, names] of Object.entries({ head, body, armour })) {
        for (const name of names) assert(combined.has(name), `${component} node ${name} is absent from combined`);
    }
    assert(
        combined.size === head.size + body.size + armour.size,
        'head+body+armour node counts do not add up to combined'
    );

    // Armour nodes are generated by T24, so the recipe pins their exact stable
    // names (no wildcard) and the prefix used by the adapter rename.
    const armourNodes = recipe.armourNodes;
    assert(armourNodes !== undefined, 'armourNodes is required');
    const prefix = armourNodes.prefix;
    assert(prefix !== undefined, 'armourNodes.prefix is required');
    assert(armourNodes.count === armour.size, `armourNodes.count ${armourNodes.count} != ${armour.size}`);
    for (const name of armour) assert(name.startsWith(prefix), `armour node ${name} lacks prefix ${prefix}`);

    const nodeMaterials = recipe.nodeMaterials;
    assert(nodeMaterials !== undefined, 'nodeMaterials is required');
    for (const name of [...head, ...body]) {
        assert(nodeMaterials[name] !== undefined, `base node ${name} has no nodeMaterials entry`);
        assert(
            Object.values(recipe.materials).some((material) => material.materialName === nodeMaterials[name]),
            `node ${name} points at unknown material ${nodeMaterials[name]}`
        );
    }
    // Armour meshes carry 1-2 primitives (plate + dark solidified rim), so they use
    // an allow-list instead of the one-material-per-node rule.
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

    // Every asset item must map onto its declared component and stable node.
    const itemNames = new Set(recipe.assets.items.map((item) => item.nodeName));
    for (const item of recipe.assets.items) {
        assert(item.nodeName.startsWith('KnightBase_'), `unstable node name: ${item.nodeName}`);
        assert(
            recipe.components[item.component].nodes.includes(item.nodeName),
            `${item.nodeName} is not in the ${item.component} component`
        );
        assert(item.sourceLicense.includes('CC0'), `${item.nodeName} is not CC0: ${item.sourceLicense}`);
    }
    assert(recipe.assets.items.length === itemNames.size, 'duplicate asset node names');

    // Alpha policy is a T21 workaround promoted into a hard rule: only hair,
    // fringe and eyelashes may be BLEND; every other material must be OPAQUE.
    for (const [key, material] of Object.entries(recipe.materials)) {
        assert(material.materialName.startsWith('KnightBase_'), `unstable material name: ${material.materialName}`);
        const transparent = key === 'hair' || key === 'fringe' || key === 'eyelashes';
        assert(
            material.alphaMode === (transparent ? 'BLEND' : 'OPAQUE'),
            `alpha policy violation for ${key}: ${material.alphaMode}`
        );
        assert(material.textureSize >= 256 && material.textureSize <= 2048, `texture size out of budget: ${key}`);
    }

    for (const [mapId, source] of Object.entries(recipe.assets.textureSources)) {
        assert(mapId.length > 0, 'empty texture source key');
        if (source.source === 'pack') assert(source.relativePath.length > 0, `texture ${mapId} has no path`);
        if (source.source === 'artifact') assert(source.artifact.length > 0, `texture ${mapId} has no artifact`);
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
    // child mesh. It lives in the skins01 pack.
    assets.skin = join(packExtractionPath(cacheRoot, artifactById(lock, 'skins01').id), recipe.character.skin.sourceMhmat);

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
