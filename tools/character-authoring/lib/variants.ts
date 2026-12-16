/**
 * Variant roster resolution (T34).
 *
 * `recipe/character.recipe.json` keeps the published Scarlet Knight recipe at its
 * top level (every existing key still means what T26 documented) and adds a
 * `variants` array whose entries are *overrides* on those keys. This module is the
 * single place that turns the base recipe + one override into a flat, fully
 * validated recipe that the Blender generator, the GLB inspector and the browser
 * harness can consume exactly like the T26 single-knight recipe.
 *
 * Design rules enforced here:
 *   - a variant owns a stable node/material `prefix` (e.g. `Ranger`), and every
 *     node and material name must start with it, so two variants can never share a
 *     name and a component GLB stays self-describing;
 *   - every variant pins the exact ordered animation clip list; all components of
 *     one variant inherit that list because they are exported from one armature;
 *   - component partitioning (head/body[/armour] == combined) is structural, not a
 *     visual claim, and is validated per variant here and again on the GLB bytes.
 */

import { assert } from './util';
import { validateRecipe, type Recipe } from './config';

export type AnimationClip = {
    /** Clip name written into every component GLB, e.g. `idle`. */
    name: string;
    /** Source clip name inside the UAL GLB, e.g. `Idle_Loop`. */
    source: string;
    /** Exact source duration in seconds; the exported clip must match it. */
    durationS: number;
    loop: boolean;
};

export type AnimationMapping = {
    caseInsensitive: boolean;
    rootBone: string;
    pelvisBone: string;
    copyTranslation: string[];
    ignoreSourcePatterns: string[];
};

export type AnimationPlan = {
    source: {
        artifact: string;
        clipFps: number;
        license: string;
        officialSource: string;
        mirrorUrl: string;
    };
    mapping: AnimationMapping;
    clips: AnimationClip[];
};

export type VariantDefinition = {
    id: string;
    prefix: string;
    displayName: string;
    published?: boolean;
    notes?: string[];
    character?: Partial<Recipe['character']>;
    assets?: Partial<Recipe['assets']>;
    garments?: Record<string, Record<string, unknown>>;
    hair?: Record<string, unknown>;
    teeth?: Record<string, unknown>;
    materials?: Recipe['materials'];
    texturePipeline?: Recipe['texturePipeline'];
    textureRetouch?: Recipe['textureRetouch'];
    nodeMaterials?: Record<string, string>;
    components?: Record<string, { nodes: string[]; description: string }>;
    export?: Record<string, unknown>;
    armour?: Recipe['armour'] | null;
    armourNodes?: { prefix: string; builderPrefix: string; count: number };
    componentMaterials?: Record<string, string[]>;
    split?: Record<string, unknown>;
    animation?: { clips: string[] };
    // T44: sword prop override. `null` means "this variant has no sword".
    sword?: Recipe['sword'] | null;
    swordNodes?: { prefix: string; count: number };
};

export type ResolvedVariant = {
    id: string;
    prefix: string;
    displayName: string;
    published: boolean;
    /** Flat recipe: every field the generator/inspector already understands. */
    recipe: Recipe;
    /** Component names that actually exist for this variant, in export order. */
    components: string[];
    outputNames: Record<string, string>;
    animation: AnimationPlan;
};

type RawRecipe = Recipe & {
    prefix?: string;
    roster?: {
        variants?: string[];
        defaultVariant?: string;
        /**
         * T44: structured publication statement. The published bytes are the T26
         * static knight set; the T34/T44 animated rebuild is Temp-only, so a plain
         * `"scarlet-knight"` string implied the wrong thing.
         */
        publishedVariant?: { variantId: string; publicBytes: string; note: string };
    };
    variants?: VariantDefinition[];
    animation?: {
        source: AnimationPlan['source'];
        mapping: AnimationMapping;
        clips: AnimationClip[];
    };
};

/**
 * Shared playback group every component of one person joins. The group's default
 * clip index is the index of `idle` in the pinned clip list (0 for every variant),
 * and `assemblyMetadata`/the manifest writer derive it from the resolved plan so it
 * cannot drift from the exported animation order.
 */
export const PEOPLE_ANIMATION_GROUP = 'idle';

function clipTable(recipe: RawRecipe): Map<string, AnimationClip> {
    const table = new Map<string, AnimationClip>();
    for (const clip of recipe.animation?.clips ?? []) {
        assert(!table.has(clip.name), `duplicate animation clip name: ${clip.name}`);
        assert(clip.durationS > 0, `clip ${clip.name} has no duration`);
        assert(clip.source.length > 0, `clip ${clip.name} has no source`);
        table.set(clip.name, clip);
    }
    assert(table.size > 0, 'recipe.animation.clips is required for the T34 roster');
    return table;
}

/**
 * Merge one variant override over the base recipe. Scalars/records are replaced
 * except for the four sections where inheritance is the point: `character`
 * (macros/skin only need overriding when they change), `export` (output names are
 * per variant, budgets may stay shared), `assets.textureSources` (all variants use
 * the same CC0 material maps) and `split` (neck cut is per proportion).
 */
function mergeVariant(base: RawRecipe, variant: VariantDefinition, plan: AnimationPlan): Recipe {
    const shared = base;
    const merged: Record<string, unknown> = { ...shared };
    merged.schema = 'typecrate.character-authoring.recipe/v2';
    merged.variantId = variant.id;
    merged.prefix = variant.prefix;
    merged.displayName = variant.displayName;
    merged.status = (shared as Record<string, unknown>).status;
    merged.notes = [...((shared.notes as string[] | undefined) ?? []), ...(variant.notes ?? [])];
    merged.character = {
        ...shared.character,
        ...(variant.character ?? {}),
        // The rig is shared by definition: every variant is authored on the same
        // 53-joint game_engine skeleton so one clip retarget serves all of them.
        rig: shared.character.rig
    };
    merged.assets = {
        sources: shared.assets.sources,
        textureSources: {
            ...shared.assets.textureSources,
            ...(variant.assets?.textureSources ?? {})
        },
        items: variant.assets?.items ?? shared.assets.items
    };
    merged.garments = variant.garments ?? shared.garments;
    merged.hair = variant.hair ?? shared.hair;
    merged.teeth = { ...shared.teeth, ...(variant.teeth ?? {}) };
    merged.materials = variant.materials ?? shared.materials;
    // The offline texture steps are per variant: the ranger/warden tint a different
    // garment atlas and swap hair/eye/brow maps, so the pipeline cannot be shared.
    merged.texturePipeline = variant.texturePipeline ?? shared.texturePipeline;
    // T54: the geometry-masked retouch is per variant (only the warden needs it). Without
    // this line the block would be silently dropped and the warden would ship the
    // unretouched MakeHuman nail paint while the recipe claimed a fix.
    merged.textureRetouch = variant.textureRetouch ?? shared.textureRetouch;
    merged.nodeMaterials = variant.nodeMaterials ?? shared.nodeMaterials;
    merged.components = variant.components ?? shared.components;
    merged.split = { ...shared.split, ...(variant.split ?? {}) };
    merged.export = {
        ...shared.export,
        ...(variant.export ?? {}),
        outputNames: (variant.export?.outputNames as Record<string, string> | undefined) ?? (shared.export.outputNames as Record<string, string>)
    };
    merged.armour = variant.armour === null ? null : (variant.armour ?? shared.armour);
    merged.armourNodes = variant.armourNodes ?? (merged.armour === null ? undefined : shared.armourNodes);
    merged.componentMaterials = variant.componentMaterials ?? (merged.armour === null ? undefined : shared.componentMaterials);
    // T44 sword inheritance is component-driven: the published Scarlet variant is a
    // minimal override (it inherits the base recipe), so it must inherit the base
    // sword *only because* the base components declare a sword mesh. A variant whose
    // own component block has no sword (the ranger) never inherits one.
    const effectiveComponents = variant.components ?? shared.components;
    const inheritsSword = effectiveComponents.sword !== undefined;
    merged.sword = variant.sword === null ? null : (variant.sword ?? (inheritsSword ? (shared.sword ?? null) : null));
    merged.swordNodes = variant.swordNodes ?? (merged.sword === null || merged.sword === undefined ? undefined : shared.swordNodes);
    merged.animation = plan;
    return merged as unknown as Recipe;
}

function variantClipPlan(base: RawRecipe, variant: VariantDefinition): AnimationPlan {
    const table = clipTable(base);
    const names = variant.animation?.clips;
    assert(names !== undefined && names.length > 0, `variant ${variant.id} pins no animation clips`);
    const clips = names.map((name) => {
        const clip = table.get(name);
        assert(clip !== undefined, `variant ${variant.id} references unknown clip ${name}`);
        return clip;
    });
    assert(new Set(names).size === names.length, `variant ${variant.id} repeats an animation clip`);
    const source = base.animation?.source;
    const mapping = base.animation?.mapping;
    assert(source !== undefined && mapping !== undefined, 'recipe.animation.source/mapping is required');
    return { source, mapping, clips };
}

/**
 * Component list for a variant. Armour is optional: the ranger ships head + body
 * only, so `combined` is head+body and no armour file exists. The partition rule
 * is identical in both shapes.
 */
function variantComponents(recipe: Recipe): string[] {
    const components = Object.keys(recipe.components);
    for (const required of ['combined', 'head', 'body']) assert(components.includes(required), `variant is missing the ${required} component`);
    // Export order is stable and drives every report/assembly; the sword prop, when
    // present, is its own component after the body set.
    return [
        'combined',
        'head',
        'body',
        ...(components.includes('armour') ? ['armour'] : []),
        ...(components.includes('sword') ? ['sword'] : [])
    ];
}

export function resolveVariant(base: Recipe, variantId: string): ResolvedVariant {
    const raw = base as RawRecipe;
    const variants = raw.variants ?? [];
    assert(variants.length > 0, 'recipe.variants is required for the T34 roster');
    const variant = variants.find((candidate) => candidate.id === variantId);
    assert(variant !== undefined, `unknown variant ${variantId}; known: ${variants.map((candidate) => candidate.id).join(', ')}`);
    const plan = variantClipPlan(raw, variant);
    const recipe = mergeVariant(raw, variant, plan);
    validateRecipe(recipe, variant.prefix);
    const components = variantComponents(recipe);
    const outputNames = recipe.export.outputNames as Record<string, string>;
    for (const component of components) assert(outputNames[component] !== undefined, `variant ${variantId} has no output name for ${component}`);
    // A variant with armour must ship a full component set; a variant without must
    // not smuggle one in through export.outputNames.
    if (!components.includes('armour')) assert(outputNames.armour === undefined, `variant ${variantId} declares an armour output but no armour component`);
    if (!components.includes('sword')) assert(outputNames.sword === undefined, `variant ${variantId} declares a sword output but no sword component`);
    return {
        id: variant.id,
        prefix: variant.prefix,
        displayName: variant.displayName,
        published: variant.published === true,
        recipe,
        components,
        outputNames,
        animation: plan
    };
}

export function resolveVariants(base: Recipe): ResolvedVariant[] {
    const raw = base as RawRecipe;
    const ids = raw.roster?.variants ?? (raw.variants ?? []).map((variant) => variant.id);
    assert(ids.length > 0, 'recipe.roster.variants is empty');
    assert(new Set(ids).size === ids.length, 'recipe.roster.variants repeats an id');
    const resolved = ids.map((id) => resolveVariant(base, id));
    // Stable, unique prefixes are what make the per-variant node names unambiguous
    // in one future assembly; two variants may not share a skeleton node prefix.
    const prefixes = new Set(resolved.map((variant) => variant.prefix));
    assert(prefixes.size === resolved.length, 'two variants share a node prefix');
    // Every component of every variant must carry the same clip list, which is
    // only possible if the schedule itself is shared; pin it once here.
    for (let index = 1; index < resolved.length; index += 1) {
        assert(
            resolved[index].animation.source.artifact === resolved[0].animation.source.artifact,
            'variants disagree about the animation source artifact'
        );
    }
    return resolved;
}

export function variantById(variants: ResolvedVariant[], id: string): ResolvedVariant {
    const found = variants.find((variant) => variant.id === id);
    assert(found !== undefined, `unknown variant ${id}`);
    return found;
}

/** Metadata block a future assembly runtime (T32/P0) can consume per person. */
export function assemblyMetadata(variant: ResolvedVariant): Record<string, unknown> {
    // The shared group's default clip index is pinned by the exported clip order,
    // not by a hand-written number: `idle` is index 0 for every variant.
    const idleIndex = variant.animation.clips.findIndex((clip) => clip.name === 'idle');
    const defaultIndex = idleIndex >= 0 ? idleIndex : 0;
    return {
        id: variant.id,
        displayName: variant.displayName,
        prefix: variant.prefix,
        animationGroup: PEOPLE_ANIMATION_GROUP,
        defaultClip: variant.animation.clips[defaultIndex]?.name ?? null,
        defaultClipIndex: defaultIndex,
        clips: variant.animation.clips.map((clip, index) => ({ index, name: clip.name, durationS: clip.durationS, loop: clip.loop })),
        components: Object.fromEntries(
            variant.components.map((component) => [
                component,
                {
                    uri: `assets/people/${variant.outputNames[component]}`,
                    role: component,
                    // Every component carries the whole clip list, so one group start
                    // synchronises the head, body, armour and held sword.
                    animationGroup: PEOPLE_ANIMATION_GROUP,
                    defaultClipIndex: defaultIndex,
                    clips: variant.animation.clips.map((clip) => clip.name)
                }
            ])
        )
    };
}
