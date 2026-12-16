// Manifest construction for `cinematic.asset/v1` and `cinematic.assembly/v1`.
//
// The schemas are defined by cinematic-core (`crates/core/src/asset.rs`, `assembly.rs`) with
// `deny_unknown_fields`, so every document here is written to exactly those shapes. Two
// consequences drive the design:
//   * an ASSEMBLY has no bounds of its own — core derives them from component transforms and each
//     asset's declared local AABB, so the AABB written here must be the animation ENVELOPE (rest pose
//     ∪ every clip frame) or a spinning wheel would be culled;
//   * a LEAF can only join one animation group and a group selects one CLIP INDEX, so mirrored wheels
//     use an authored `spin-reverse` clip (index 1) instead of a direction flag, and a front wheel that
//     must roll *and* steer uses the combined `drive-steer` clip (index 2/3).
//
// This module also flattens a resolved component tree into a render plan for the Blender evidence
// renderer, so the renderer never re-implements core's resolver.

import type { Box3 } from './math';

/** Authored TRS in core's convention: translation + Euler degrees (Ry*Rx*Rz) + positive scale. */
export type ManifestTransform = {
    translation: [number, number, number];
    rotation_deg: [number, number, number];
    scale: [number, number, number];
};

/** One `cinematic.asset/v1` document. */
export type AssetManifest = {
    schema: 'cinematic.asset/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    source: { uri: string; scene: number; animation?: { clip: number; autoplay: boolean; repeat: boolean } };
    bounds: { min: [number, number, number]; max: [number, number, number] };
    root: { transform: ManifestTransform; controllable: boolean };
    provenance: { license: string; author: string; url: string; attribution: string };
};

/** One animation group declaration (core: `AssemblyAnimationState`). */
export type ManifestAnimationState = { clip: number; play: boolean; repeat: boolean; speed: number };

/** One `cinematic.assembly/v1` document. */
export type AssemblyManifest = {
    schema: 'cinematic.assembly/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    root: { transform: ManifestTransform; controllable: boolean };
    animation_groups?: Record<string, ManifestAnimationState>;
    components: {
        name: string;
        asset?: string;
        assembly?: string;
        transform?: ManifestTransform;
        animation_group?: string;
        animation?: ManifestAnimationState;
    }[];
};

/** A flattened leaf for the evidence renderer (not part of any shipped schema). */
export type RenderLeaf = {
    assembly: string;
    key: string;
    assetId: string;
    /** Repo-relative GLB path. */
    assetPath: string;
    clip: number | null;
    transform: ManifestTransform;
};

/** Identity placement. */
export function identityTransform(): ManifestTransform {
    return { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] };
}

/** Round to millimetres / 0.01° so manifests are diff-stable. */
function round3(values: [number, number, number]): [number, number, number] {
    return values.map((value) => Math.round(value * 1000) / 1000) as [number, number, number];
}

/** Yaw-only frame (all placements this pipeline authors are yaw + uniform scale). */
export function yawFrame(translation: [number, number, number], yawDegrees: number, scale: [number, number, number] = [1, 1, 1]): ManifestTransform {
    return { translation: round3(translation), rotation_deg: [0, yawDegrees, 0], scale };
}

/**
 * Compose parent ∘ child for yaw-only frames.
 *
 * The child's translation is rotated by the PARENT's yaw (not the summed yaw), and the yaws add. Every
 * authored frame in this pipeline is yaw-only by construction; if a pitched frame is ever needed this
 * must become a real 4x4 composition (and core's `from_trs` is the reference implementation).
 */
export function composeYawFrames(parent: ManifestTransform, child: ManifestTransform): ManifestTransform {
    const yaw = (parent.rotation_deg[1] * Math.PI) / 180;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    const [x, y, z] = child.translation;
    const [px, py, pz] = parent.translation;
    return {
        translation: round3([px + x * cos + z * sin, py + y, pz - x * sin + z * cos]),
        rotation_deg: round3([0, parent.rotation_deg[1] + child.rotation_deg[1], 0]),
        scale: [parent.scale[0] * child.scale[0], parent.scale[1] * child.scale[1], parent.scale[2] * child.scale[2]],
    };
}

/** Build an asset manifest from an inspected component. */
export function makeAsset(options: {
    id: string;
    name: string;
    group: string;
    description: string;
    uri: string;
    /** Animation-envelope local bounds from the GLB inspection. */
    bounds: Box3;
    defaultClip: number | null;
    provenance: AssetManifest['provenance'];
}): AssetManifest {
    return {
        schema: 'cinematic.asset/v1',
        id: options.id,
        name: options.name,
        group: options.group,
        description: options.description,
        source: {
            uri: options.uri,
            scene: 0,
            // Autoplay is always false: every animated leaf is driven by a runtime parameter
            // (speed / steer / traverse / elevation), never by the asset default.
            ...(options.defaultClip === null
                ? {}
                : { animation: { clip: options.defaultClip, autoplay: false, repeat: true } }),
        },
        bounds: { min: round3(options.bounds.min), max: round3(options.bounds.max) },
        root: { transform: identityTransform(), controllable: true },
        provenance: options.provenance,
    };
}

/**
 * Flatten an assembly tree (any depth) into renderer leaves.
 *
 * Mirrors core's resolution order: depth-first components, nested assemblies expanded in place, the
 * nested definition's own `root` ignored, and the clip resolved from the leaf's group (falling back to
 * the component's own animation, then the asset default).
 */
export function flattenAssembly(
    library: { assets: Map<string, AssetManifest>; assemblies: Map<string, AssemblyManifest>; assetPaths: Map<string, string> },
    assemblyId: string,
): RenderLeaf[] {
    const leaves: RenderLeaf[] = [];
    const rootAssembly = library.assemblies.get(assemblyId);
    if (!rootAssembly) throw new Error(`flattenAssembly: unknown assembly ${assemblyId}`);

    const visit = (assembly: AssemblyManifest, parentFrame: ManifestTransform, path: string[]): void => {
        for (const component of assembly.components) {
            const frame = composeYawFrames(parentFrame, component.transform ?? identityTransform());
            const key = [...path, component.name].join('/');
            if (component.asset) {
                const asset = library.assets.get(component.asset);
                if (!asset) throw new Error(`flattenAssembly: unknown asset ${component.asset}`);
                const groupName = component.animation_group;
                const clip = groupName
                    ? (assembly.animation_groups?.[groupName]?.clip ?? null)
                    : (component.animation?.clip ?? asset.source.animation?.clip ?? null);
                leaves.push({
                    assembly: assemblyId,
                    key,
                    assetId: component.asset,
                    assetPath: library.assetPaths.get(component.asset) ?? asset.source.uri,
                    clip,
                    transform: frame,
                });
                continue;
            }
            const nested = library.assemblies.get(component.assembly!);
            if (!nested) throw new Error(`flattenAssembly: unknown assembly ${component.assembly}`);
            visit(nested, frame, [...path, component.name]);
        }
    };
    visit(rootAssembly, identityTransform(), []);
    return leaves;
}
