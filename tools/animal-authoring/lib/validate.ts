/**
 * Policy checks over a GLB inspection report. The inspector reports raw facts;
 * this module knows what the T37 roster requires (triangle budgets, texture
 * limits, clip contract, loop seams, ground contact, skin/weight integrity) and
 * turns deviations into errors/warnings.
 *
 * Everything is pure so the same checks run in the pipeline and in tests.
 */

import type { GlbReport } from './glb';
import { clipSpec, defaultClip, type SpeciesSpec } from './recipe';
import { arrayEach, objectEach } from '@presource/core';

export type Violation = { code: string; message: string };
export type ValidationResult = { errors: Violation[]; warnings: Violation[] };

const TRI_TOLERANCE_LOW = 0.72;
const TRI_TOLERANCE_HIGH = 1.3;
const DURATION_TOLERANCE_S = 0.06;
const LOOP_SEAM_DEG = 2.5;
const LOOP_SEAM_M = 0.02;
const GROUND_MIN_M = -0.012;
const GROUND_MAX_M = 0.012;
const AIRBORNE_PENETRATION_WARN_M = -0.05;
const ROOT_DRIFT_LOOP_M = 0.05;
const ROOT_DRIFT_ACTION_M = 0.25;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const WEIGHT_SUM_TOLERANCE = 0.01;
const MAX_INFLUENCES = 4;

function error(errors: Violation[], code: string, message: string): void {
    errors.push({ code, message });
}

function warn(warnings: Violation[], code: string, message: string): void {
    warnings.push({ code, message });
}

/**
 * Validate one optimized GLB against the roster recipe. `source` is the
 * inspection of the raw source (when available): material alpha/double-sided
 * policy and joint count are compared against it so decimation cannot silently
 * change the shipped appearance rules.
 */
export function validateGlbReport(report: GlbReport, species: SpeciesSpec, source?: GlbReport): ValidationResult {
    const errors: Violation[] = [];
    const warnings: Violation[] = [];

    // Container basics.
    if (report.asset.version !== '2.0') error(errors, 'asset-version', `${species.id}: glTF asset version ${report.asset.version} != 2.0`);
    if (report.cameras !== 0) error(errors, 'cameras', `${species.id}: ${report.cameras} camera(s) exported`);
    if (report.lights) error(errors, 'lights', `${species.id}: punctual light extension exported`);
    if (report.extensionsRequired.length > 0) error(errors, 'extensions-required', `${species.id}: required extensions ${report.extensionsRequired.join(', ')}`);
    if (report.bytes > MAX_FILE_BYTES) warn(warnings, 'file-size', `${species.id}: ${(report.bytes / 1024 / 1024).toFixed(2)} MB exceeds ${(MAX_FILE_BYTES / 1024 / 1024).toFixed(1)} MB budget`);

    // Identity root: gameplay code may translate/rotate the assembly root freely.
    arrayEach(report.sceneRoots, ({ value }) => {
        if (!value.identity) error(errors, 'root-identity', `${species.id}: scene root ${value.name ?? value.index} is not identity (${JSON.stringify(value)})`);
    });

    // Triangle budget: decimation must hit the real-time target without gutting
    // the silhouette. Lower bound catches over-decimation, upper catches a
    // missing/no-op decimate pass.
    const low = Math.round(species.targetTris * TRI_TOLERANCE_LOW);
    const high = Math.round(species.targetTris * TRI_TOLERANCE_HIGH);
    if (report.tris < low || report.tris > high) error(errors, 'tri-budget', `${species.id}: ${Math.round(report.tris)} tris outside ${low}..${high} (target ${species.targetTris})`);

    // Attributes needed by the runtime: UVs, normals, skin data on every
    // primitive, and tangents wherever a normal map is bound (MikkTSpace).
    arrayEach(report.primitives, ({ value }) => {
        const label = `${species.id}: mesh ${value.mesh} prim ${value.primitive}`;
        if (!value.hasUvs) error(errors, 'uv-missing', `${label} has no TEXCOORD_0`);
        if (!value.attributes.includes('NORMAL')) error(errors, 'normal-missing', `${label} has no NORMAL`);
        if (!value.hasSkinAttributes) error(errors, 'skin-attributes-missing', `${label} has no JOINTS_0/WEIGHTS_0`);
        if (value.normalMapped && !value.hasTangents) error(errors, 'tangent-missing', `${label} uses a normal map without TANGENT`);
    });
    if (report.skins.length === 0) error(errors, 'skin-missing', `${species.id}: no skin`);
    const jointCount = report.skins[0]?.joints ?? 0;
    const expectedJoints = species.expectedJoints ?? source?.skins[0]?.joints;
    if (expectedJoints !== undefined && jointCount !== expectedJoints) {
        error(errors, 'joint-count', `${species.id}: ${jointCount} joints != expected ${expectedJoints}`);
    }

    // Weight audit: 4 influences max, normalized sums, every vertex skinned to a
    // valid joint.
    if (report.weights.maxInfluences > MAX_INFLUENCES) error(errors, 'weight-influences', `${species.id}: ${report.weights.maxInfluences} influences > ${MAX_INFLUENCES}`);
    if (report.weights.maxSumError > WEIGHT_SUM_TOLERANCE) error(errors, 'weight-sum', `${species.id}: weight sum error ${report.weights.maxSumError.toFixed(4)}`);
    if (report.weights.zeroWeightVertices > 0) error(errors, 'weight-zero', `${species.id}: ${report.weights.zeroWeightVertices} vertices have zero weight`);
    if (report.weights.invalidJointRefs > 0) error(errors, 'weight-joint', `${species.id}: ${report.weights.invalidJointRefs} joint indices out of range`);
    if (report.weights.hasSecondJointSet) error(errors, 'weight-second-set', `${species.id}: JOINTS_1 exported (>4 influences)`);

    // Textures: 512-1K policy; formats must be embedded and web-safe.
    if (report.images.length === 0) warn(warnings, 'texture-none', `${species.id}: no embedded textures`);
    arrayEach(report.images, ({ value }) => {
        if (value.width > species.maxTextureEdge || value.height > species.maxTextureEdge) {
            error(errors, 'texture-size', `${species.id}: image ${value.name ?? value.index} is ${value.width}x${value.height} > ${species.maxTextureEdge}`);
        }
        if (value.mimeType !== 'image/png' && value.mimeType !== 'image/jpeg') {
            error(errors, 'texture-format', `${species.id}: image ${value.name ?? value.index} has mime ${value.mimeType ?? 'none'}`);
        }
        if (value.bytes === 0) error(errors, 'texture-empty', `${species.id}: image ${value.name ?? value.index} has no bytes`);
    });

    // Material policy: all roster sources are opaque; compare alpha/double-sided
    // against the source by material name so hair/feather cards stay two-sided.
    if (report.materials.length === 0) error(errors, 'material-missing', `${species.id}: no materials`);
    arrayEach(report.materials, ({ value }) => {
        if (value.alphaMode !== 'OPAQUE') error(errors, 'alpha-mode', `${species.id}: material ${value.name ?? value.index} alphaMode ${value.alphaMode}`);
        if (value.extensions.length > 0) warn(warnings, 'material-extension', `${species.id}: material ${value.name ?? value.index} uses ${value.extensions.join(', ')}`);
        if (source !== undefined) {
            const original = source.materials.find((material) => material.name === value.name);
            if (original !== undefined && original.doubleSided !== value.doubleSided) {
                error(errors, 'double-sided', `${species.id}: material ${value.name} doubleSided ${value.doubleSided} != source ${original.doubleSided}`);
            }
        }
    });

    // Clip contract: exact names, durations, groups, loop seams and ground.
    const expectedNames = species.clips.map((clip) => clip.name).sort();
    const actualNames = report.clips.map((clip) => clip.name).sort();
    if (actualNames.join('|') !== expectedNames.join('|')) {
        error(errors, 'clip-set', `${species.id}: clips [${actualNames.join(', ')}] != expected [${expectedNames.join(', ')}]`);
    }
    arrayEach(report.clips, ({ value: clip }) => {
        const spec = species.clips.find((candidate) => candidate.name === clip.name);
        if (spec === undefined) return;
        if (Math.abs(clip.durationS - spec.durationS) > DURATION_TOLERANCE_S) {
            error(errors, 'clip-duration', `${species.id}/${clip.name}: ${clip.durationS.toFixed(3)}s != expected ${spec.durationS}s`);
        }
        if (clip.channels === 0) error(errors, 'clip-empty', `${species.id}/${clip.name}: no channels`);
        if (!clip.name) error(errors, 'clip-name', `${species.id}: unnamed clip`);
        if (spec.loop) {
            if (clip.loopSeamDeg > LOOP_SEAM_DEG) error(errors, 'loop-seam-rotation', `${species.id}/${clip.name}: loop seam ${clip.loopSeamDeg.toFixed(2)} deg > ${LOOP_SEAM_DEG}`);
            if (clip.loopSeamTranslationM > LOOP_SEAM_M) error(errors, 'loop-seam-translation', `${species.id}/${clip.name}: loop seam ${clip.loopSeamTranslationM.toFixed(4)} m > ${LOOP_SEAM_M}`);
            // A loop may sway through the stride; what must not persist is net
            // displacement, i.e. the root ending somewhere else than it started.
            if (clip.rootWorldNetDriftM > ROOT_DRIFT_LOOP_M) error(errors, 'root-drift', `${species.id}/${clip.name}: net loop root drift ${clip.rootWorldNetDriftM.toFixed(3)} m > ${ROOT_DRIFT_LOOP_M}`);
        } else if (clip.rootWorldDriftM > ROOT_DRIFT_ACTION_M) {
            warn(warnings, 'root-drift-action', `${species.id}/${clip.name}: action root drift ${clip.rootWorldDriftM.toFixed(3)} m`);
        }
        if (spec.airborne === true) {
            // Flight clips are expected off the ground; only deep penetration
            // (wings through the floor) is worth a warning.
            if (clip.groundMinY < AIRBORNE_PENETRATION_WARN_M) {
                warn(warnings, 'ground-airborne-penetration', `${species.id}/${clip.name}: airborne clip dips ${clip.groundMinY.toFixed(3)} m below ground`);
            }
        } else {
            if (clip.groundMinY < GROUND_MIN_M) error(errors, 'ground-penetration', `${species.id}/${clip.name}: lowest vertex ${clip.groundMinY.toFixed(4)} m < ${GROUND_MIN_M}`);
            if (clip.groundMinY > GROUND_MAX_M) error(errors, 'ground-floating', `${species.id}/${clip.name}: no vertex reaches the ground (lowest ${clip.groundMinY.toFixed(4)} m)`);
        }
    });
    const defaultName = defaultClip(species).name;
    if (!report.clips.some((clip) => clip.name === defaultName)) error(errors, 'default-clip', `${species.id}: default clip ${defaultName} missing`);

    // Animation envelope sanity: the file must not collapse/extrude wildly.
    const bind = report.bindBounds;
    if (bind !== null) {
        const height = bind.max[1] - bind.min[1];
        if (height <= 0.05) error(errors, 'bind-bounds', `${species.id}: bind height ${height.toFixed(3)} m is implausible`);
        if (Math.abs(bind.min[1]) > 0.02) error(errors, 'bind-ground', `${species.id}: bind pose lowest Y ${bind.min[1].toFixed(4)} != 0`);
    } else {
        error(errors, 'bind-bounds', `${species.id}: no skinned bind bounds`);
    }

    // Provenance: the embedded copyright line must survive optimisation.
    if (report.asset.copyright === null) warn(warnings, 'copyright-missing', `${species.id}: asset.copyright is empty`);

    // Descriptor contract: every clip must land in a named group and exactly one
    // clip may be the default.
    const groups: Record<string, number> = {};
    arrayEach(species.clips, ({ value }) => {
        if (!value.group) error(errors, 'clip-group', `${species.id}/${value.name}: empty clip group`);
        groups[value.group] = (groups[value.group] ?? 0) + 1;
    });
    if (Object.keys(groups).length === 0) error(errors, 'clip-groups', `${species.id}: no clip groups`);
    if (species.clips.filter((clip) => clip.default === true).length !== 1) error(errors, 'default-count', `${species.id}: expected exactly one default clip`);

    return { errors, warnings };
}

/** Convenience: clip specs in manifest order for reports/descriptors. */
export function clipManifest(species: SpeciesSpec): Array<{ name: string; group: string; loop: boolean; default: boolean; durationS: number }> {
    return species.clips.map((clip) => ({
        name: clip.name,
        group: clip.group,
        loop: clip.loop,
        default: clip.default === true,
        durationS: clip.durationS
    }));
}

export { clipSpec };
