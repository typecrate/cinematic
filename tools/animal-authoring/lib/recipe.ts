/**
 * Typed access to the tracked animal roster recipe.
 *
 * The recipe is the single source of truth for expected clip names/durations,
 * source hashes and budget targets. Verification never reads those values from
 * an output GLB; doing so would let a broken export define its own expectations.
 */

import { readJson, RECIPE_PATH, sha256File, fileSize, assert, resolveRepoPath, type JsonRecord } from './util';
import { arrayEach } from '@presource/core';

export type ClipSpec = {
    name: string;
    durationS: number;
    loop: boolean;
    group: string;
    default?: boolean;
    airborne?: boolean;
};

export type SourceSpec = {
    file: string;
    url: string;
    pageUrl?: string;
    bytes: number;
    sha256: string;
    author: string;
    authorUrl: string;
    license: string;
    licenseUrl: string;
    copyright: string;
};

export type SpeciesSpec = {
    id: string;
    label: string;
    kind: string;
    form: string;
    pipeline: 'glb-optimize' | 'blend-convert';
    targetTris: number;
    maxTextureEdge: number;
    source: SourceSpec;
    clips: ClipSpec[];
    expectedJoints?: number;
    walk?: {
        mode: 'authored' | 'retarget';
        reason: string;
        frames: number;
        fps: number;
        clip: string;
        group: string;
    };
};

export type AnimalRecipe = {
    schema: string;
    roster: string;
    blenderVersion: string;
    species: SpeciesSpec[];
};

export function loadRecipe(path = RECIPE_PATH): AnimalRecipe {
    const raw = readJson<AnimalRecipe>(path);
    assert(raw.schema === 'animal-authoring/v1', `unsupported recipe schema: ${raw.schema}`);
    assert(Array.isArray(raw.species) && raw.species.length > 0, 'recipe has no species');
    const seen = new Set<string>();
    arrayEach(raw.species, ({ value }) => {
        assert(!seen.has(value.id), `duplicate species id: ${value.id}`);
        seen.add(value.id);
        assert(value.clips.some((clip) => clip.default === true), `${value.id}: no default clip`);
        const groups = new Set<string>();
        arrayEach(value.clips, ({ value: clip }) => {
            groups.add(clip.group);
            assert(clip.group.length > 0, `${value.id}/${clip.name}: empty clip group`);
            assert(clip.durationS > 0, `${value.id}/${clip.name}: duration must be positive`);
        });
        assert(groups.size > 0, `${value.id}: no clip groups`);
    });
    return raw;
}

/** Verify archived raw source bytes against the recipe before any conversion. */
export function verifySource(species: SpeciesSpec): { path: string; bytes: number; sha256: string } {
    const path = resolveRepoPath(species.source.file);
    const bytes = fileSize(path);
    const sha256 = sha256File(path);
    assert(bytes === species.source.bytes, `${species.id}: source bytes ${bytes} != recipe ${species.source.bytes}`);
    assert(sha256 === species.source.sha256, `${species.id}: source sha256 ${sha256} != recipe ${species.source.sha256}`);
    return { path, bytes, sha256 };
}

export function speciesById(recipe: AnimalRecipe, id: string): SpeciesSpec {
    const found = recipe.species.find((species) => species.id === id);
    assert(found !== undefined, `unknown species id: ${id}`);
    return found;
}

export function clipSpec(species: SpeciesSpec, name: string): ClipSpec {
    const found = species.clips.find((clip) => clip.name === name);
    assert(found !== undefined, `${species.id}: unknown clip ${name}`);
    return found;
}

export function defaultClip(species: SpeciesSpec): ClipSpec {
    const found = species.clips.find((clip) => clip.default === true);
    assert(found !== undefined, `${species.id}: no default clip`);
    return found;
}

/** Serialisable shape used by manifests and descriptors. */
export function speciesSummary(species: SpeciesSpec): JsonRecord {
    return {
        id: species.id,
        label: species.label,
        kind: species.kind,
        form: species.form,
        pipeline: species.pipeline,
        source: species.source,
        clips: species.clips
    };
}
