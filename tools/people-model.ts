/**
 * Pure, deterministic builders for the modular Scarlet Knight character.
 *
 * This module owns the shared person-local coordinate frame and the head/body/
 * armour builders. It has no filesystem side effects: import it to compose a
 * variation or to assert structure in a test. The checked-in write/check CLI is
 * `tools/generate-people.ts`, which imports `createCharacterModels()` and
 * `serialize()` from here.
 *
 * Contract: every node uses absolute person-local coordinates (feet at local
 * y=0, facing +Z). The combined document is exactly `[head, body, armour]`; the
 * standalone documents wrap one builder each in the same root frame. See the
 * package README and `crates/core/tests/characters.rs`.
 */
// Minimal structural types for cinematic.model/v1. They intentionally model only
// the primitives this generator uses (cuboid/cylinder/uv_sphere + groups); the
// Rust schema remains the authority and is covered by the JSON Schema + tests.
export type Vec3 = [number, number, number];

export type Geometry =
    | { kind: 'cuboid'; size: Vec3 }
    | { kind: 'cylinder'; radius: number; height: number; segments: number }
    | { kind: 'uv_sphere'; radius: number; segments: number; rings: number };

export interface Transform {
    translation: Vec3;
    rotation_deg: Vec3;
    scale: Vec3;
}

export interface Material {
    base_color: [number, number, number, number];
    roughness: number;
    metallic: number;
    emissive: [number, number, number];
}

export interface ModelNode {
    name?: string;
    geometry?: Geometry;
    transform?: Transform;
    material?: Material;
    parts?: ModelNode[];
    controllable?: boolean;
}

export interface ModelFile {
    schema: 'cinematic.model/v1';
    id: string;
    name: string;
    group: 'people';
    description: string;
    root: ModelNode;
}

export interface CharacterOptions {
    /**
     * Optional sword accessory. The builder default is false (a reusable armour
     * set need not carry a weapon); the checked-in reference silhouette includes
     * the downward longsword, so the authored files pass true below.
     */
    includeSword?: boolean;
}

export interface GeneratedSource {
    fileName: string;
    model: ModelFile;
}

const ZERO: Vec3 = [0, 0, 0];
const UNIT: Vec3 = [1, 1, 1];

// ---------------------------------------------------------------------------
// Color/material helpers
// ---------------------------------------------------------------------------

/**
 * Convert one sRGB channel (0..1) to linear. Materials in the model language are
 * linear RGBA, but authoring swatches are much easier to reason about in sRGB.
 */
function linearChannel(channel: number): number {
    const value = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    // Six decimals keeps the checked-in JSON stable and readable while staying far
    // below any visible color difference.
    return Math.round(value * 1_000_000) / 1_000_000;
}

/** `#rrggbb` -> linear RGB tuple. */
function linearRgb(hex: string): [number, number, number] {
    const packed = Number.parseInt(hex.replace('#', ''), 16);
    if (!Number.isFinite(packed) || hex.replace('#', '').length !== 6) {
        throw new Error(`Invalid color swatch: ${hex}`);
    }
    return [
        linearChannel(((packed >> 16) & 0xff) / 255),
        linearChannel(((packed >> 8) & 0xff) / 255),
        linearChannel((packed & 0xff) / 255)
    ];
}

/** Opaque linear PBR material from an sRGB swatch. */
function material(hex: string, roughness: number, metallic: number): Material {
    const [red, green, blue] = linearRgb(hex);
    return {
        base_color: [red, green, blue, 1],
        roughness,
        metallic,
        emissive: [0, 0, 0]
    };
}

// Palette chosen from the reference: burgundy hair, pale skin, silver/dark steel
// plate, ivory high-neck blouse, brown belt, navy skirt, dark boots. Roughness /
// metallic differences make the plate and gold read as metal under the same
// neutral lighting used by the dashboard.
const SKIN = material('#fff0e6', 0.55, 0);
const HAIR = material('#85243d', 0.48, 0);
const HAIR_LIGHT = material('#a33a52', 0.42, 0);
const EYE_WHITE = material('#fffaf4', 0.35, 0);
const EYE = material('#1b0f0c', 0.3, 0);
const BROW = material('#541824', 0.6, 0);
const LIP = material('#c06a74', 0.55, 0);
const BLOUSE = material('#f8f4ec', 0.72, 0);
const BLOUSE_SHADE = material('#e7dfd2', 0.75, 0);
const TIGHTS = material('#383042', 0.85, 0);
const SKIRT = material('#303c5c', 0.86, 0);
const SKIRT_LIGHT = material('#64769e', 0.82, 0);
const BOOTS = material('#4b3322', 0.6, 0.05);
const SOLE = material('#241a14', 0.8, 0);
const BELT = material('#7a5132', 0.65, 0.05);
const STEEL = material('#b9c3cf', 0.32, 0.82);
const STEEL_BRIGHT = material('#e4ebf2', 0.24, 0.88);
const STEEL_DARK = material('#7d8794', 0.42, 0.75);
const GOLD = material('#e3c078', 0.3, 0.9);
const LEATHER = material('#4a2d1d', 0.7, 0.05);

// ---------------------------------------------------------------------------
// Low-level node builders
// ---------------------------------------------------------------------------

function transform(translation: Vec3, rotation: Vec3 = ZERO, scale: Vec3 = UNIT): Transform {
    return { translation, rotation_deg: rotation, scale };
}

function cuboid(
    name: string,
    size: Vec3,
    translation: Vec3,
    surface: Material,
    rotation: Vec3 = ZERO
): ModelNode {
    return {
        name,
        geometry: { kind: 'cuboid', size },
        transform: transform(translation, rotation),
        material: surface
    };
}

function cylinder(
    name: string,
    radius: number,
    height: number,
    segments: number,
    translation: Vec3,
    surface: Material,
    options: { rotation?: Vec3; scale?: Vec3 } = {}
): ModelNode {
    return {
        name,
        geometry: { kind: 'cylinder', radius, height, segments },
        transform: transform(translation, options.rotation ?? ZERO, options.scale ?? UNIT),
        material: surface
    };
}

/**
 * Unit-sphere primitive scaled into an ellipsoid. Authoring radii directly is
 * clearer than a radius plus derived non-uniform scale; schema scale stays
 * strictly positive, and the Rust generator applies it to positions/normals.
 */
function ellipsoid(
    name: string,
    radii: Vec3,
    translation: Vec3,
    surface: Material,
    options: { rotation?: Vec3; segments?: number; rings?: number } = {}
): ModelNode {
    return {
        name,
        geometry: {
            kind: 'uv_sphere',
            radius: 1,
            segments: options.segments ?? 12,
            rings: options.rings ?? 8
        },
        transform: transform(translation, options.rotation ?? ZERO, radii),
        material: surface
    };
}

function group(name: string, parts: ModelNode[]): ModelNode {
    return { name, parts };
}

// All four sources share this exact root transform. The location is open ground
// east of Tideglass Isle / north of the Sun Skiff's approach, clear of every
// authored scene asset (documented in models/README.md).
const CHARACTER_ROOT_TRANSLATION: Vec3 = [20, 0, 2];
const CHARACTER_ROOT_ROTATION: Vec3 = [0, 0, 0];
const CHARACTER_ROOT_SCALE: Vec3 = [1, 1, 1];

// ---------------------------------------------------------------------------
// Head: neck, face, and the long burgundy hair mass. All coordinates are
// person-local; nothing here is relative to a body group.
// ---------------------------------------------------------------------------

export function buildHead(): ModelNode {
    const parts: ModelNode[] = [
        // Neck stays with the head so the standalone head source is a complete
        // head-and-neck unit; the body supplies the high collar around it.
        cylinder('neck', 0.047, 0.13, 12, [0, 1.62, 0], SKIN),

        // Skull + jaw: adult 8-head stylization. The jaw ellipsoid moves the chin
        // forward/down from the sphere without changing the skull silhouette.
        ellipsoid('skull', [0.105, 0.113, 0.108], [0, 1.72, 0], SKIN, {
            segments: 20,
            rings: 14
        }),
        ellipsoid('jaw', [0.082, 0.068, 0.083], [0, 1.657, 0.012], SKIN, {
            segments: 14,
            rings: 10
        }),
        ellipsoid('ear-left', [0.012, 0.026, 0.016], [0.103, 1.715, 0.002], SKIN, {
            segments: 8,
            rings: 6
        }),
        ellipsoid('ear-right', [0.012, 0.026, 0.016], [-0.103, 1.715, 0.002], SKIN, {
            segments: 8,
            rings: 6
        }),

        // Facial details sit slightly in front of the skull/jaw surfaces so they
        // read at dashboard scale without z-fighting.
        ellipsoid('nose', [0.012, 0.017, 0.013], [0, 1.704, 0.107], SKIN, {
            segments: 8,
            rings: 6
        }),
        ellipsoid('eye-white-left', [0.018, 0.011, 0.009], [0.038, 1.722, 0.1005], EYE_WHITE, {
            segments: 8,
            rings: 6
        }),
        ellipsoid('eye-white-right', [0.018, 0.011, 0.009], [-0.038, 1.722, 0.1005], EYE_WHITE, {
            segments: 8,
            rings: 6
        }),
        ellipsoid('iris-left', [0.0075, 0.009, 0.004], [0.038, 1.721, 0.108], EYE, {
            segments: 8,
            rings: 6
        }),
        ellipsoid('iris-right', [0.0075, 0.009, 0.004], [-0.038, 1.721, 0.108], EYE, {
            segments: 8,
            rings: 6
        }),
        cuboid('brow-left', [0.045, 0.009, 0.008], [0.043, 1.749, 0.1005], BROW, [0, 0, 6]),
        cuboid('brow-right', [0.045, 0.009, 0.008], [-0.043, 1.749, 0.1005], BROW, [0, 0, -6]),
        cuboid('lips', [0.038, 0.010, 0.010], [0, 1.672, 0.1005], LIP),

        // Hair: a crown/back mass plus long locks. The back mass is offset behind
        // the body so it overlaps the cuirass backplate rather than the face; the
        // longest locks end near hip height, matching the reference.
        ellipsoid('hair-crown', [0.120, 0.105, 0.118], [0, 1.744, -0.018], HAIR, {
            segments: 18,
            rings: 12
        }),
        ellipsoid('hair-back', [0.130, 0.220, 0.075], [0, 1.570, -0.130], HAIR, {
            segments: 16,
            rings: 12
        }),
        ellipsoid('hair-lower', [0.105, 0.200, 0.065], [0, 1.280, -0.140], HAIR, {
            segments: 14,
            rings: 10
        }),
        ellipsoid('hair-waist', [0.080, 0.140, 0.055], [0, 1.110, -0.130], HAIR, {
            segments: 12,
            rings: 8
        }),
        ellipsoid('lock-back-left', [0.045, 0.260, 0.045], [0.075, 1.200, -0.145], HAIR, {
            segments: 10,
            rings: 8
        }),
        ellipsoid('lock-back-right', [0.045, 0.260, 0.045], [-0.075, 1.200, -0.145], HAIR, {
            segments: 10,
            rings: 8
        }),
        ellipsoid('lock-side-left', [0.025, 0.180, 0.030], [0.105, 1.430, 0.020], HAIR, {
            segments: 10,
            rings: 8,
            rotation: [0, 0, 3]
        }),
        ellipsoid('lock-side-right', [0.025, 0.180, 0.030], [-0.105, 1.430, 0.020], HAIR, {
            segments: 10,
            rings: 8,
            rotation: [0, 0, -3]
        }),
        // Two forward locks fall over the breastplate so the very long hair reads
        // from the front as well as from the back; reference hair frames the chest.
        ellipsoid('lock-front-left', [0.020, 0.160, 0.028], [0.125, 1.320, 0.100], HAIR, {
            segments: 8,
            rings: 8,
            rotation: [0, 0, 4]
        }),
        ellipsoid('lock-front-right', [0.020, 0.160, 0.028], [-0.125, 1.320, 0.100], HAIR, {
            segments: 8,
            rings: 8,
            rotation: [0, 0, -4]
        }),
        ellipsoid('bangs-center', [0.100, 0.032, 0.030], [0, 1.800, 0.082], HAIR, {
            segments: 12,
            rings: 8
        }),
        ellipsoid('bangs-left', [0.044, 0.052, 0.028], [0.072, 1.778, 0.073], HAIR, {
            segments: 10,
            rings: 8,
            rotation: [0, 0, 14]
        }),
        ellipsoid('bangs-right', [0.044, 0.052, 0.028], [-0.072, 1.778, 0.073], HAIR, {
            segments: 10,
            rings: 8,
            rotation: [0, 0, -14]
        }),
        ellipsoid('fringe-left', [0.020, 0.075, 0.028], [0.106, 1.727, 0.045], HAIR, {
            segments: 8,
            rings: 6,
            rotation: [0, 0, 6]
        }),
        ellipsoid('fringe-right', [0.020, 0.075, 0.028], [-0.106, 1.727, 0.045], HAIR, {
            segments: 8,
            rings: 6,
            rotation: [0, 0, -6]
        }),
        // One slightly lighter strand on top gives the very dark hair a readable
        // highlight under the neutral dashboard lighting.
        ellipsoid('hair-highlight', [0.055, 0.014, 0.020], [0.030, 1.833, 0.030], HAIR_LIGHT, {
            segments: 8,
            rings: 6
        })
    ];
    return group('head', parts);
}

// ---------------------------------------------------------------------------
// Body: clothed figure only (no plate). Ivory blouse, navy pleated skirt, brown
// belt, dark boots and skin hands. Armour is layered on top by buildArmour().
// ---------------------------------------------------------------------------

// Shared absolute arm layout for the body and armour builders. Both components
// must occupy the same frame, so the layered plate reads exactly over the sleeve.
// Asymmetry is deliberate: the left arm hangs relaxed and slightly away from the
// skirt, while the right arm pitches 18 degrees forward to present the longsword
// clear of the skirt volume (a straight hanging arm would bury both hand and
// blade inside the pleated bell in the front view).
interface ArmLayout {
    suffix: 'left' | 'right';
    shoulder: Vec3;
    upper: Vec3;
    upperRotation: Vec3;
    elbow: Vec3;
    forearm: Vec3;
    forearmRotation: Vec3;
    cuff: Vec3;
    cuffRotation: Vec3;
    hand: Vec3;
    rerebrace: Vec3;
    rerebraceRotation: Vec3;
    couter: Vec3;
    vambrace: Vec3;
    vambraceRotation: Vec3;
    vambraceCuff: Vec3;
    vambraceCuffRotation: Vec3;
    gauntlet: Vec3;
    knuckle: Vec3;
}

function armLayout(side: 1 | -1): ArmLayout {
    const suffix = side > 0 ? 'left' : 'right';
    if (side > 0) {
        // Relaxed left arm: 8 degrees outward from the shoulder clears the skirt
        // bell so the vambrace and gauntlet do not read as a patch on the fabric.
        const outward: Vec3 = [0, 0, 8];
        return {
            suffix,
            shoulder: [0.205, 1.490, 0],
            upper: [0.222, 1.366, 0],
            upperRotation: outward,
            elbow: [0.240, 1.243, 0],
            forearm: [0.257, 1.129, 0],
            forearmRotation: outward,
            cuff: [0.275, 1.014, 0],
            cuffRotation: outward,
            hand: [0.283, 0.958, 0.008],
            rerebrace: [0.223, 1.366, 0],
            rerebraceRotation: outward,
            couter: [0.240, 1.243, 0.003],
            vambrace: [0.257, 1.129, 0],
            vambraceRotation: outward,
            vambraceCuff: [0.275, 1.014, 0],
            vambraceCuffRotation: outward,
            gauntlet: [0.283, 0.955, 0.008],
            knuckle: [0.283, 0.957, 0.052]
        };
    }
    // Forward-pitched right arm: a downward 0.25 + 0.25 arm at 18 degrees moves
    // the wrist to z ~0.155; the hand sits just in front of the hip/skirt side.
    const pitch: Vec3 = [-18, 0, 0];
    return {
        suffix,
        shoulder: [-0.205, 1.490, 0],
        upper: [-0.205, 1.371, 0.039],
        upperRotation: pitch,
        elbow: [-0.205, 1.252, 0.077],
        forearm: [-0.205, 1.133, 0.116],
        forearmRotation: pitch,
        cuff: [-0.205, 1.014, 0.155],
        cuffRotation: pitch,
        hand: [-0.205, 0.962, 0.170],
        rerebrace: [-0.205, 1.370, 0.039],
        rerebraceRotation: pitch,
        couter: [-0.205, 1.252, 0.077],
        vambrace: [-0.205, 1.133, 0.116],
        vambraceRotation: pitch,
        vambraceCuff: [-0.205, 1.014, 0.155],
        vambraceCuffRotation: pitch,
        gauntlet: [-0.205, 0.958, 0.173],
        knuckle: [-0.205, 0.960, 0.219]
    };
}

function buildArm(side: 1 | -1): ModelNode {
    const layout = armLayout(side);
    // Body cuff rotation is perceptible only on the pitched right arm; rotate the
    // cylinder with the forearm so the sleeve does not shear at the wrist.
    return group(`arm-${layout.suffix}`, [
        // Blouse shoulder puff closes the torso/arm seam; the pauldron covers most
        // of it in the combined model.
        ellipsoid(`shoulder-${layout.suffix}`, [0.062, 0.072, 0.062], layout.shoulder, BLOUSE, {
            segments: 10,
            rings: 8
        }),
        cylinder(`upper-${layout.suffix}`, 0.047, 0.250, 12, layout.upper, BLOUSE, {
            rotation: layout.upperRotation
        }),
        ellipsoid(`elbow-${layout.suffix}`, [0.050, 0.050, 0.050], layout.elbow, BLOUSE, {
            segments: 8,
            rings: 6
        }),
        cylinder(`forearm-${layout.suffix}`, 0.044, 0.250, 12, layout.forearm, BLOUSE, {
            rotation: layout.forearmRotation
        }),
        cylinder(`cuff-${layout.suffix}`, 0.052, 0.035, 12, layout.cuff, BLOUSE_SHADE, {
            rotation: layout.cuffRotation
        }),
        ellipsoid(`hand-${layout.suffix}`, [0.042, 0.055, 0.036], layout.hand, SKIN, {
            segments: 10,
            rings: 8
        })
    ]);
}

function buildLeg(side: 1 | -1): ModelNode {
    const x = side * 0.125;
    const suffix = side > 0 ? 'left' : 'right';
    return group(`leg-${suffix}`, [
        cylinder(`thigh-${suffix}`, 0.075, 0.360, 12, [x, 0.800, 0], TIGHTS),
        ellipsoid(`knee-${suffix}`, [0.062, 0.058, 0.062], [x, 0.600, 0], TIGHTS, {
            segments: 8,
            rings: 6
        }),
        cylinder(`calf-${suffix}`, 0.058, 0.320, 12, [x, 0.420, 0], TIGHTS),
        // Knee-high boot: the shaft reaches just under the knee, the cuff sits
        // proud of the greave top so the boot still reads in the standalone body.
        cylinder(`boot-shaft-${suffix}`, 0.067, 0.500, 12, [x, 0.310, 0], BOOTS),
        cylinder(`boot-cuff-${suffix}`, 0.078, 0.045, 12, [x, 0.555, 0], BOOTS),
        cuboid(`foot-${suffix}`, [0.100, 0.055, 0.190], [x, 0.0475, 0.045], BOOTS),
        cuboid(`sole-${suffix}`, [0.112, 0.025, 0.210], [x, 0.0125, 0.045], SOLE)
    ]);
}

export function buildBody(): ModelNode {
    // Torso uses smooth ellipsoids for a stylized adult silhouette: shoulders a
    // little wider than the waist, hips present but not exaggerated. The armour
    // shell follows these volumes closely rather than replacing them.
    const torso = group('torso', [
        ellipsoid('chest', [0.180, 0.155, 0.105], [0, 1.380, 0], BLOUSE, {
            segments: 16,
            rings: 12
        }),
        cylinder('waist', 0.107, 0.160, 16, [0, 1.180, 0], BLOUSE, { scale: [1, 1, 0.82] }),
        ellipsoid('hips', [0.155, 0.105, 0.115], [0, 1.010, 0], BLOUSE, {
            segments: 16,
            rings: 10
        }),
        cylinder('collar', 0.074, 0.135, 12, [0, 1.585, 0], BLOUSE),
        cuboid('placket', [0.014, 0.190, 0.008], [0, 1.360, 0.103], BLOUSE_SHADE)
    ]);

    const belt = group('belt', [
        cylinder('band', 0.157, 0.075, 16, [0, 1.115, 0], BELT, { scale: [1, 1, 0.88] }),
        cuboid('buckle', [0.055, 0.050, 0.020], [0, 1.115, 0.144], GOLD)
    ]);

    // Ten overlap-flared panels around a solid core read as a pleated skirt at
    // dashboard distance. Alternating panels sit at a slightly larger radius and
    // use a lighter navy tone, creating real fold relief instead of a flat bell.
    // Panel rotation: yaw places the panel normal radially outward; the -10 degree
    // pitch flares the hem away from the legs.
    const skirtParts: ModelNode[] = [
        cylinder('core', 0.200, 0.440, 20, [0, 0.880, 0], SKIRT, { scale: [1, 1, 0.82] })
    ];
    for (let index = 0; index < 10; index += 1) {
        const angle = index * 36;
        const radians = (angle * Math.PI) / 180;
        const raised = index % 2 === 1;
        skirtParts.push(
            cuboid(
                `pleat-${String(index + 1).padStart(2, '0')}`,
                [0.160, 0.480, 0.022],
                [Math.sin(radians) * (raised ? 0.246 : 0.222), 0.875, Math.cos(radians) * (raised ? 0.246 : 0.222)],
                raised ? SKIRT_LIGHT : SKIRT,
                [-10, angle, 0]
            )
        );
    }

    return group('body', [
        torso,
        buildArm(1),
        buildArm(-1),
        belt,
        group('skirt', skirtParts),
        buildLeg(1),
        buildLeg(-1)
    ]);
}

// ---------------------------------------------------------------------------
// Armour: articulated silver/dark-steel plate over the body frame, plus the
// optional downward longsword in the character's right hand (-X when facing +Z).
// ---------------------------------------------------------------------------

function buildArmourArm(side: 1 | -1): ModelNode {
    const layout = armLayout(side);
    const suffix = layout.suffix;
    return group(`arm-${suffix}`, [
        // Three overlapping pauldron lames; each tilts further outward/down so the
        // large layered silhouette reads from the front. They stay centered on the
        // shoulder even though the right arm below pitches forward.
        ellipsoid(
            `pauldron-upper-${suffix}`,
            [0.115, 0.058, 0.132],
            [side * 0.228, 1.505, 0],
            STEEL,
            { segments: 16, rings: 10, rotation: [0, 0, side * 12] }
        ),
        ellipsoid(
            `pauldron-mid-${suffix}`,
            [0.100, 0.047, 0.115],
            [side * 0.252, 1.447, 0],
            STEEL_DARK,
            { segments: 14, rings: 8, rotation: [0, 0, side * 18] }
        ),
        ellipsoid(
            `pauldron-low-${suffix}`,
            [0.080, 0.038, 0.095],
            [side * 0.272, 1.391, 0],
            STEEL,
            { segments: 12, rings: 8, rotation: [0, 0, side * 24] }
        ),
        ellipsoid(`pauldron-rivet-${suffix}`, [0.018, 0.010, 0.018], [side * 0.190, 1.550, 0.030], GOLD, {
            segments: 8,
            rings: 6
        }),
        cylinder(`rerebrace-${suffix}`, 0.059, 0.160, 12, layout.rerebrace, STEEL, {
            rotation: layout.rerebraceRotation
        }),
        ellipsoid(`couter-${suffix}`, [0.066, 0.055, 0.062], layout.couter, STEEL_DARK, {
            segments: 10,
            rings: 8
        }),
        cuboid(`couter-fin-${suffix}`, [0.018, 0.050, 0.055], [
            layout.couter[0],
            layout.couter[1],
            layout.couter[2] - 0.065
        ], STEEL),
        cylinder(`vambrace-${suffix}`, 0.053, 0.205, 12, layout.vambrace, STEEL, {
            rotation: layout.vambraceRotation
        }),
        cylinder(`vambrace-cuff-${suffix}`, 0.059, 0.036, 12, layout.vambraceCuff, STEEL_DARK, {
            rotation: layout.vambraceCuffRotation
        }),
        ellipsoid(`gauntlet-${suffix}`, [0.050, 0.062, 0.042], layout.gauntlet, STEEL, {
            segments: 10,
            rings: 8
        }),
        cuboid(`knuckle-${suffix}`, [0.052, 0.020, 0.020], layout.knuckle, STEEL_DARK)
    ]);
}

function buildArmourLeg(side: 1 | -1): ModelNode {
    const x = side * 0.125;
    const suffix = side > 0 ? 'left' : 'right';
    return group(`leg-${suffix}`, [
        ellipsoid(`poleyn-${suffix}`, [0.076, 0.066, 0.068], [x, 0.590, 0.030], STEEL, {
            segments: 10,
            rings: 8
        }),
        cuboid(`poleyn-fin-${suffix}`, [0.014, 0.045, 0.050], [x, 0.590, -0.040], STEEL_DARK),
        cylinder(`greave-${suffix}`, 0.073, 0.300, 12, [x, 0.390, 0.006], STEEL),
        cylinder(`greave-rim-${suffix}`, 0.078, 0.022, 12, [x, 0.542, 0.006], STEEL_DARK),
        cuboid(`greave-ridge-${suffix}`, [0.018, 0.270, 0.012], [x, 0.390, 0.074], STEEL_BRIGHT),
        cuboid(`sabaton-${suffix}`, [0.105, 0.050, 0.170], [x, 0.055, 0.045], STEEL_DARK),
        cuboid(`sabaton-toe-${suffix}`, [0.085, 0.032, 0.060], [x, 0.046, 0.145], STEEL)
    ]);
}

export function buildArmour(options: CharacterOptions = {}): ModelNode {
    // Builder default is no sword so the armour set can be reused without a
    // weapon; createCharacterModels() opts in because the checked-in reference
    // silhouette needs the downward longsword. The accessory is a named group so
    // it is easy to find/remove in the combined tree.
    const includeSword = options.includeSword ?? false;
    const swordX = -0.205;
    const parts: ModelNode[] = [
        group('cuirass', [
            // The breastplate is a close shell over the blouse chest, with two
            // shallow forged domes and a raised central ridge. The shaping is
            // armour-appropriate, not a bare-anatomy emphasis.
            ellipsoid('breastplate', [0.196, 0.162, 0.118], [0, 1.380, 0.004], STEEL, {
                segments: 20,
                rings: 12
            }),
            ellipsoid('breast-dome-left', [0.080, 0.058, 0.020], [0.066, 1.405, 0.110], STEEL, {
                segments: 14,
                rings: 10
            }),
            ellipsoid('breast-dome-right', [0.080, 0.058, 0.020], [-0.066, 1.405, 0.110], STEEL, {
                segments: 14,
                rings: 10
            }),
            cuboid('breast-ridge', [0.010, 0.170, 0.012], [0, 1.370, 0.121], STEEL_BRIGHT),
            ellipsoid('plackart', [0.158, 0.082, 0.107], [0, 1.235, 0.006], STEEL, {
                segments: 16,
                rings: 10
            }),
            cylinder('gorget', 0.083, 0.060, 16, [0, 1.525, 0], STEEL_DARK, {
                scale: [1, 1, 0.90]
            }),
            cylinder('gorget-rim', 0.075, 0.022, 16, [0, 1.560, 0], STEEL_BRIGHT, {
                scale: [1, 1, 0.90]
            })
        ]),
        buildArmourArm(1),
        buildArmourArm(-1),
        group('faulds', [
            // Three articulated waist lames hang over the skirt; their radii are
            // deliberately larger than the skirt at the same heights so the plate
            // stays visible in front of the cloth instead of being swallowed by it.
            cylinder('band-upper', 0.230, 0.060, 16, [0, 1.040, 0], STEEL, {
                scale: [1, 1, 0.95]
            }),
            cylinder('band-mid', 0.250, 0.060, 16, [0, 0.980, 0], STEEL_DARK, {
                scale: [1, 1, 0.95]
            }),
            cylinder('band-lower', 0.270, 0.060, 16, [0, 0.920, 0], STEEL, {
                scale: [1, 1, 0.95]
            }),
            ellipsoid('tasset-left', [0.075, 0.115, 0.025], [0.155, 0.985, 0.245], STEEL, {
                segments: 10,
                rings: 8,
                rotation: [0, 0, 8]
            }),
            ellipsoid('tasset-right', [0.075, 0.115, 0.025], [-0.155, 0.985, 0.245], STEEL, {
                segments: 10,
                rings: 8,
                rotation: [0, 0, -8]
            }),
            ellipsoid('tasset-rivet-left', [0.013, 0.013, 0.013], [0.155, 1.075, 0.258], GOLD, {
                segments: 8,
                rings: 6
            }),
            ellipsoid('tasset-rivet-right', [0.013, 0.013, 0.013], [-0.155, 1.075, 0.258], GOLD, {
                segments: 8,
                rings: 6
            })
        ]),
        buildArmourLeg(1),
        buildArmourLeg(-1)
    ];

    if (includeSword) {
        // The blade pivots forward from the crossguard (rotation -16 about X) so
        // the point clears the skirt bell; from the front it still reads as the
        // reference's downward longsword.
        const bladePitch: Vec3 = [-16, 0, 0];
        parts.push(
            group('sword', [
                // Longsword held point-down in the right gauntlet. Grip and pommel
                // sit inside/above the forward-pitched hand; the crossguard sits
                // just below it, and the blade leans away from the skirt volume.
                ellipsoid('pommel', [0.026, 0.020, 0.026], [swordX, 1.005, 0.190], GOLD, {
                    segments: 8,
                    rings: 6
                }),
                cylinder('grip', 0.013, 0.130, 8, [swordX, 0.940, 0.190], LEATHER),
                cuboid('crossguard', [0.190, 0.020, 0.028], [swordX, 0.873, 0.190], STEEL_DARK),
                cuboid('blade', [0.044, 0.780, 0.012], [swordX, 0.498, 0.2975], STEEL_BRIGHT, bladePitch),
                cuboid('fuller', [0.010, 0.700, 0.004], [swordX, 0.499, 0.3015], STEEL, bladePitch),
                ellipsoid('tip', [0.022, 0.036, 0.007], [swordX, 0.103, 0.411], STEEL_BRIGHT, {
                    segments: 8,
                    rings: 6,
                    rotation: bladePitch
                })
            ])
        );
    }

    return group('armour', parts);
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

function createRoot(parts: ModelNode[], controllable: boolean): ModelNode {
    return {
        transform: transform(CHARACTER_ROOT_TRANSLATION, CHARACTER_ROOT_ROTATION, CHARACTER_ROOT_SCALE),
        controllable,
        parts
    };
}

function createModel(
    id: string,
    name: string,
    description: string,
    parts: ModelNode[],
    controllable: boolean
): ModelFile {
    return {
        schema: 'cinematic.model/v1',
        id,
        name,
        group: 'people',
        description,
        root: createRoot(parts, controllable)
    };
}

/**
 * Build all four authored sources from the same three component builders.
 *
 * The combined model is literally `[head, body, armour]`; the standalone files
 * wrap one builder each in the same root frame. That is what makes the components
 * align exactly and what the Rust structural test pins.
 */
export function createCharacterModels(): GeneratedSource[] {
    const head = buildHead();
    const body = buildBody();
    // The checked-in reference includes the longsword (optional in the raw
    // builder); it lives in the armour group so the combined scene has one
    // cohesive loadout.
    const armour = buildArmour({ includeSword: true });

    const combined = createModel(
        'people.scarlet-knight',
        'Scarlet Knight',
        'A modular adult woman knight: very long burgundy hair, pale face, ivory high-neck blouse, dark navy pleated skirt and boots beneath silver/dark-steel articulated plate with layered pauldrons, faulds, greaves, gauntlets and a downward longsword. The exact same head/body/armour builders also emit the three standalone inspection sources.',
        [head, body, armour],
        true
    );

    const headModel = createModel(
        'people.scarlet-knight-head',
        'Scarlet Knight Head',
        'Standalone head component of the Scarlet Knight modular character: neck, pale face with dark eyes, bangs and very long burgundy hair. Shares the exact person-local coordinates and root placement of the combined model; inspect alone or overlay with the body/armour sources.',
        [head],
        false
    );

    const bodyModel = createModel(
        'people.scarlet-knight-body',
        'Scarlet Knight Body',
        'Standalone body component of the Scarlet Knight modular character: ivory high-neck blouse with sleeves, skin hands, brown waist belt, dark navy pleated skirt, tights and dark knee-high boots. No plate armour; shares the combined model frame exactly.',
        [body],
        false
    );

    const armourModel = createModel(
        'people.scarlet-knight-armour',
        'Scarlet Knight Armour',
        'Standalone armour component of the Scarlet Knight modular character: shaped steel cuirass and gorget, three-lame pauldrons, rerebraces, couters, vambraces, gauntlets, fauld bands, tassets, poleyns, greaves, sabatons and the optional downward longsword accessory. Shares the combined model frame exactly.',
        [armour],
        false
    );

    return [
        { fileName: 'scarlet-knight.json', model: combined },
        { fileName: 'scarlet-knight-head.json', model: headModel },
        { fileName: 'scarlet-knight-body.json', model: bodyModel },
        { fileName: 'scarlet-knight-armour.json', model: armourModel }
    ];
}

export function serialize(model: ModelFile): string {
    // Stable checked-in formatting: two-space indent, trailing newline, no key
    // sorting (declaration order documents the authored structure). Numeric-only
    // arrays (size/translation/rotation/scale/colors) are collapsed onto one line
    // so the files stay readable and diff-friendly instead of one number per row.
    const json = JSON.stringify(model, null, 2).replace(
        /\[(\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)*\s*)\]/g,
        (_match: string, contents: string) => `[${contents.trim().replace(/\s*,\s*/g, ', ')}]`
    );
    return `${json}\n`;
}
