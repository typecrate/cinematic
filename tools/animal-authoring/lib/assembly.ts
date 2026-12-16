/**
 * Catalog-ready manifests for authored animals, aligned with the cinematic
 * runtime's *actual* schemas (not a provisional shape):
 *
 *   - `cinematic.asset/v1`         crates/core/src/asset.rs  (one imported GLB)
 *   - `cinematic.assembly/v1`      crates/core/src/assembly.rs (component tree)
 *
 * An animal is a single skinned GLB today, so it gets one asset leaf and a
 * one-component assembly wrapper. The wrapper is not ceremony: it reserves the
 * stable component path (`body`) and a shared animation group (`idle`) that
 * future saddle/harness/armour parts can join without changing the animal id.
 *
 * Declared asset bounds are the union of every sampled clip frame, rounded
 * outward and grounded to y=0 exactly like the shipped fixture manifests
 * (assets/README.md), because core derives pivot/camera framing from them and
 * never inspects the GLB. Bind bounds and per-clip envelopes live in the
 * evidence document, which is not a runtime schema.
 *
 * T37 emits these to `Temp/t37/out/assemblies/` only. `promotion.targetUri` is
 * the document-relative URI a future catalog task would serve; nothing is copied
 * into public/ here.
 */

import type { GlbReport } from './glb';
import type { SpeciesSpec } from './recipe';
import { defaultClip } from './recipe';
import { relativeToRepo } from './util';
import { arrayEach } from '@presource/core';

type Vector3 = [number, number, number];

export type AssetTransform = {
    translation: Vector3;
    rotation_deg: Vector3;
    scale: Vector3;
};

export type AssetRootDocument = { transform: AssetTransform; controllable: boolean };

/** `cinematic.asset/v1` — exactly the fields accepted by AssetFile. */
export type AssetManifest = {
    schema: 'cinematic.asset/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    source: {
        uri: string;
        scene: number;
        animation: { clip: number; autoplay: boolean; repeat: boolean };
    };
    bounds: { min: Vector3; max: Vector3 };
    root: AssetRootDocument;
    provenance: { license: string; author: string; url: string; attribution: string };
};

/** `cinematic.assembly/v1` — exactly the fields accepted by AssemblyFile. */
export type AssemblyManifest = {
    schema: 'cinematic.assembly/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    root: AssetRootDocument;
    animation_groups: Record<string, { clip: number; play: boolean; repeat: boolean; speed: number }>;
    components: Array<{ name: string; asset: string; transform: AssetTransform; animation_group: string }>;
};

/** Non-runtime evidence bundle kept beside the manifests. */
export type AssemblyEvidence = {
    schema: 'animal-assembly-evidence/v1';
    id: string;
    species: string;
    assetId: string;
    assemblyId: string;
    component: { name: string; role: string; strategy: string };
    promotion: { targetUri: string; publicPath: string; promoted: false; catalog: false };
    metrics: { tris: number; vertices: number; joints: number; textures: number; maxTextureEdge: number; bytes: number; sha256: string };
    bounds: {
        bind: { min: Vector3; max: Vector3 };
        animation: { min: Vector3; max: Vector3 };
        clips: Record<string, { min: Vector3; max: Vector3 }>;
    };
    clips: Array<{ name: string; index: number; durationS: number; loop: boolean; group: string; default: boolean }>;
    materials: Array<{ name: string; alphaMode: string; doubleSided: boolean }>;
    provenance: {
        author: string;
        authorUrl: string;
        license: string;
        licenseUrl: string;
        attribution: string;
        source: { url: string; bytes: number; sha256: string };
        modifications: string[];
        evidence: string[];
        quality: string;
    };
    validation: { errors: number; warnings: number; report: string };
};

export type AssemblyBundle = {
    asset: AssetManifest;
    assembly: AssemblyManifest;
    evidence: AssemblyEvidence;
};

export type AssemblyContext = {
    /** Output GLB path, repo-relative. */
    path: string;
    modifications: string[];
    evidence: string[];
    reportPath: string;
    errors: number;
    warnings: number;
};

function identityRoot(): AssetRootDocument {
    return {
        transform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
        controllable: true
    };
}

function roundOutward(value: number, direction: -1 | 1): number {
    const scale = 10_000;
    return (direction < 0 ? Math.floor(value * scale) : Math.ceil(value * scale)) / scale;
}

/**
 * Union of the per-clip skinned envelopes, rounded outward. A tiny negative
 * minimum Y is float noise from skinning, not penetration; it is clamped to the
 * ground plane as the fixture manifests do. Every axis must keep positive extent.
 */
function animationEnvelope(report: GlbReport): { min: Vector3; max: Vector3 } {
    const min: Vector3 = [Infinity, Infinity, Infinity];
    const max: Vector3 = [-Infinity, -Infinity, -Infinity];
    arrayEach(report.clips, ({ value: clip }) => {
        for (let axis = 0; axis < 3; axis += 1) {
            min[axis] = Math.min(min[axis], clip.bounds.min[axis]);
            max[axis] = Math.max(max[axis], clip.bounds.max[axis]);
        }
    });
    if (!Number.isFinite(min[0]) || !Number.isFinite(max[0])) {
        return { min: [0, 0, 0], max: [0.001, 0.001, 0.001] };
    }
    const rounded: { min: Vector3; max: Vector3 } = {
        min: [roundOutward(min[0], -1), roundOutward(min[1], -1), roundOutward(min[2], -1)],
        max: [roundOutward(max[0], 1), roundOutward(max[1], 1), roundOutward(max[2], 1)]
    };
    // Clamp only sub-millimetre skinning noise to the floor; real sub-cm
    // penetration stays declared so the envelope strictly contains the clip.
    if (rounded.min[1] >= -0.0005 && rounded.min[1] <= 0.01) rounded.min[1] = 0;
    for (let axis = 0; axis < 3; axis += 1) {
        if (rounded.max[axis] - rounded.min[axis] < 0.001) rounded.max[axis] = rounded.min[axis] + 0.001;
    }
    return rounded;
}

function assetIdOf(species: SpeciesSpec): string {
    return `cinematic.animal.${species.id}`;
}

function assemblyIdOf(species: SpeciesSpec): string {
    return `cinematic.animal.${species.id}.rig`;
}

function descriptionOf(species: SpeciesSpec, report: GlbReport): string {
    const clipNames = report.clips.map((clip) => clip.name).join(', ');
    return `${species.label}: ${Math.round(report.tris).toLocaleString('en-US')}-triangle ${species.form} with ${report.skins[0]?.joints ?? 0} joints and clips ${clipNames}. Decimated, loop-sealed and ground-clamped for real-time wasm/WebGL2 (game-grade, not photoreal). Source: ${species.source.author}, ${species.source.license}.`;
}

function clipIndex(report: GlbReport, name: string): number {
    const clip = report.clips.find((candidate) => candidate.name === name);
    if (clip === undefined) throw new Error(`clip ${name} missing from report`);
    return clip.index;
}

/**
 * Build the paired manifests + evidence for one animal. The stable ids are
 * `cinematic.animal.<species>` (asset) and `cinematic.animal.<species>.rig`
 * (assembly); the component path is `body`, the animation group is `idle`.
 */
export function buildAssemblyBundle(species: SpeciesSpec, report: GlbReport, context: AssemblyContext): AssemblyBundle {
    const assetId = assetIdOf(species);
    const assemblyId = assemblyIdOf(species);
    const defaultName = defaultClip(species).name;
    const defaultIndex = clipIndex(report, defaultName);
    const envelope = animationEnvelope(report);
    const uri = `assets/animals/${species.id}.glb`;
    const reportRelative = relativeToRepo(context.reportPath);
    const clipBounds: Record<string, { min: Vector3; max: Vector3 }> = {};
    arrayEach(report.clips, ({ value: clip }) => {
        clipBounds[clip.name] = {
            min: [
                roundOutward(clip.bounds.min[0], -1),
                roundOutward(clip.bounds.min[1], -1),
                roundOutward(clip.bounds.min[2], -1)
            ],
            max: [
                roundOutward(clip.bounds.max[0], 1),
                roundOutward(clip.bounds.max[1], 1),
                roundOutward(clip.bounds.max[2], 1)
            ]
        };
    });
    const bind = report.bindBounds ?? { min: [0, 0, 0], max: [0, 0, 0] };
    const asset: AssetManifest = {
        schema: 'cinematic.asset/v1',
        id: assetId,
        name: species.label,
        group: 'cinematic.animals',
        description: descriptionOf(species, report),
        source: {
            uri,
            scene: 0,
            animation: { clip: defaultIndex, autoplay: true, repeat: defaultClip(species).loop }
        },
        bounds: envelope,
        root: identityRoot(),
        provenance: {
            license: species.source.license,
            author: species.source.author,
            url: species.source.authorUrl,
            attribution: species.source.copyright
        }
    };
    const assembly: AssemblyManifest = {
        schema: 'cinematic.assembly/v1',
        id: assemblyId,
        name: species.label,
        group: 'cinematic.animals',
        description: `Single-body assembly wrapper for ${species.label}. The body leaf joins the 'idle' animation group (clip ${defaultIndex} = ${defaultName}); future modular parts can join the same group if they share the clip order.`,
        root: identityRoot(),
        animation_groups: {
            idle: { clip: defaultIndex, play: true, repeat: defaultClip(species).loop, speed: 1 }
        },
        components: [
            { name: 'body', asset: assetId, transform: identityRoot().transform, animation_group: 'idle' }
        ]
    };
    const evidence: AssemblyEvidence = {
        schema: 'animal-assembly-evidence/v1',
        id: assemblyId,
        species: species.id,
        assetId,
        assemblyId,
        component: {
            name: 'body',
            role: 'body',
            strategy: 'The source is one skinned mesh + one rig with no meaningful detachable part (no saddle/harness geometry); the pipeline deliberately does not invent splits. Future parts can be appended as additional components.'
        },
        promotion: { targetUri: uri, publicPath: `public/${uri}`, promoted: false, catalog: false },
        metrics: {
            tris: Math.round(report.tris),
            vertices: report.primitives.reduce((total, primitive) => total + primitive.vertices, 0),
            joints: report.skins[0]?.joints ?? 0,
            textures: report.images.length,
            maxTextureEdge: report.images.reduce((edge, image) => Math.max(edge, image.width, image.height), 0),
            bytes: report.bytes,
            sha256: report.sha256
        },
        bounds: {
            bind: { min: [bind.min[0], bind.min[1], bind.min[2]], max: [bind.max[0], bind.max[1], bind.max[2]] },
            animation: envelope,
            clips: clipBounds
        },
        clips: report.clips.map((clip) => {
            const spec = species.clips.find((candidate) => candidate.name === clip.name);
            return {
                name: clip.name,
                index: clip.index,
                durationS: Number(clip.durationS.toFixed(4)),
                loop: spec?.loop ?? false,
                group: spec?.group ?? 'clip',
                default: spec?.default === true
            };
        }),
        materials: report.materials.map((material) => ({
            name: material.name ?? `material_${material.index}`,
            alphaMode: material.alphaMode,
            doubleSided: material.doubleSided
        })),
        provenance: {
            author: species.source.author,
            authorUrl: species.source.authorUrl,
            license: species.source.license,
            licenseUrl: species.source.licenseUrl,
            attribution: species.source.copyright,
            source: { url: species.source.url, bytes: species.source.bytes, sha256: species.source.sha256 },
            modifications: context.modifications,
            evidence: [...context.evidence, reportRelative],
            quality: 'Game-grade semi-realistic source, decimated and animation-corrected for real-time wasm/WebGL2. Not scan/photoreal; limits are listed in the inspection report.'
        },
        validation: { errors: context.errors, warnings: context.warnings, report: reportRelative }
    };
    return { asset, assembly, evidence };
}

const ASSET_FIELDS = ['schema', 'id', 'name', 'group', 'description', 'source', 'bounds', 'root', 'provenance'];
const ASSEMBLY_FIELDS = ['schema', 'id', 'name', 'group', 'description', 'root', 'animation_groups', 'components'];
const TRANSFORM_FIELDS = ['translation', 'rotation_deg', 'scale'];

function keysAre(value: object, expected: string[]): boolean {
    const keys = Object.keys(value).sort();
    return keys.length === expected.length && keys.every((key, index) => key === [...expected].sort()[index]);
}

function isVec3(value: unknown): value is Vector3 {
    return Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

function identifierValid(value: string, maxLength: number): boolean {
    return value.length > 0 && value.length <= maxLength && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

/**
 * Mirror of the runtime validation rules that matter for our emitted documents,
 * including `deny_unknown_fields`. Used by the pipeline and unit tests; the Rust
 * parser remains authoritative when the catalog promotion happens.
 */
export function validateAssetManifest(asset: AssetManifest): string[] {
    const errors: string[] = [];
    if (!keysAre(asset, ASSET_FIELDS)) errors.push('asset: unexpected/missing top-level fields');
    if (asset.schema !== 'cinematic.asset/v1') errors.push('asset: wrong schema');
    if (!identifierValid(asset.id, 128)) errors.push('asset: invalid id');
    if (asset.name.trim().length === 0 || asset.name.length > 128) errors.push('asset: invalid name');
    if (!identifierValid(asset.group, 64)) errors.push('asset: invalid group');
    if (asset.description.length > 1000) errors.push('asset: description too long');
    if (!keysAre(asset.source, ['uri', 'scene', 'animation'])) errors.push('asset: source fields');
    if (!/^(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]+\.glb$/.test(asset.source.uri)) errors.push(`asset: invalid uri ${asset.source.uri}`);
    if (!Number.isInteger(asset.source.scene) || asset.source.scene < 0) errors.push('asset: scene');
    if (!keysAre(asset.source.animation, ['clip', 'autoplay', 'repeat'])) errors.push('asset: animation fields');
    if (!Number.isInteger(asset.source.animation.clip) || asset.source.animation.clip < 0) errors.push('asset: animation clip');
    if (!keysAre(asset.bounds, ['min', 'max'])) errors.push('asset: bounds fields');
    if (!isVec3(asset.bounds.min) || !isVec3(asset.bounds.max)) errors.push('asset: bounds vectors');
    else {
        for (let axis = 0; axis < 3; axis += 1) {
            if (!(asset.bounds.min[axis] < asset.bounds.max[axis])) errors.push(`asset: bounds axis ${axis} not min<max`);
        }
    }
    if (!keysAre(asset.root, ['transform', 'controllable'])) errors.push('asset: root fields');
    if (!keysAre(asset.root.transform, TRANSFORM_FIELDS)) errors.push('asset: transform fields');
    if (!isVec3(asset.root.transform.translation) || !isVec3(asset.root.transform.rotation_deg) || !isVec3(asset.root.transform.scale)) errors.push('asset: transform vectors');
    if (!keysAre(asset.provenance, ['license', 'author', 'url', 'attribution'])) errors.push('asset: provenance fields');
    if (asset.provenance.license.length === 0 || asset.provenance.license.length > 64) errors.push('asset: provenance license');
    if (asset.provenance.author.length === 0 || asset.provenance.author.length > 256) errors.push('asset: provenance author');
    if (!/^https?:\/\//.test(asset.provenance.url) || asset.provenance.url.length > 512) errors.push('asset: provenance url');
    if (asset.provenance.attribution.length === 0 || asset.provenance.attribution.length > 1000) errors.push('asset: provenance attribution');
    return errors;
}

export function validateAssemblyManifest(assembly: AssemblyManifest): string[] {
    const errors: string[] = [];
    if (!keysAre(assembly, ASSEMBLY_FIELDS)) errors.push('assembly: unexpected/missing top-level fields');
    if (assembly.schema !== 'cinematic.assembly/v1') errors.push('assembly: wrong schema');
    if (!identifierValid(assembly.id, 128)) errors.push('assembly: invalid id');
    if (assembly.name.trim().length === 0 || assembly.name.length > 128) errors.push('assembly: invalid name');
    if (!identifierValid(assembly.group, 64)) errors.push('assembly: invalid group');
    if (assembly.description.length > 1000) errors.push('assembly: description too long');
    if (!keysAre(assembly.root, ['transform', 'controllable'])) errors.push('assembly: root fields');
    const componentNames = new Set<string>();
    arrayEach(assembly.components, ({ value: component }) => {
        if (!keysAre(component, ['name', 'asset', 'transform', 'animation_group'])) errors.push(`assembly: component ${component.name} fields`);
        if (!identifierValid(component.name, 64)) errors.push(`assembly: component name ${component.name}`);
        if (componentNames.has(component.name)) errors.push(`assembly: duplicate component ${component.name}`);
        componentNames.add(component.name);
        if (!identifierValid(component.asset, 128)) errors.push(`assembly: component asset ${component.asset}`);
        if (!Object.prototype.hasOwnProperty.call(assembly.animation_groups, component.animation_group)) errors.push(`assembly: unknown group ${component.animation_group}`);
        if (!keysAre(component.transform, TRANSFORM_FIELDS)) errors.push(`assembly: component transform ${component.name}`);
    });
    const groups = Object.keys(assembly.animation_groups);
    if (groups.length === 0) errors.push('assembly: no animation groups');
    arrayEach(groups, ({ value: name }) => {
        if (!identifierValid(name, 64)) errors.push(`assembly: group name ${name}`);
        const state = assembly.animation_groups[name];
        if (!keysAre(state, ['clip', 'play', 'repeat', 'speed'])) errors.push(`assembly: group state ${name}`);
        if (state.clip === undefined || !Number.isInteger(state.clip) || state.clip < 0) errors.push(`assembly: group clip ${name}`);
        if (!(state.speed >= 0 && state.speed <= 16)) errors.push(`assembly: group speed ${name}`);
    });
    if (assembly.components.length === 0) errors.push('assembly: no components');
    return errors;
}

/** Manifest-list summary for `assemblies.json` and the run manifest. */
export function assemblySummary(bundle: AssemblyBundle): Record<string, unknown> {
    return {
        species: bundle.evidence.species,
        assetId: bundle.asset.id,
        assemblyId: bundle.assembly.id,
        uri: bundle.asset.source.uri,
        defaultClip: bundle.evidence.clips.find((clip) => clip.default)?.name,
        defaultClipIndex: bundle.asset.source.animation.clip,
        groups: Object.keys(bundle.assembly.animation_groups),
        components: bundle.assembly.components.map((component) => ({ name: component.name, asset: component.asset, animationGroup: component.animation_group })),
        bounds: bundle.asset.bounds,
        tris: bundle.evidence.metrics.tris,
        joints: bundle.evidence.metrics.joints,
        bytes: bundle.evidence.metrics.bytes,
        sha256: bundle.evidence.metrics.sha256
    };
}
