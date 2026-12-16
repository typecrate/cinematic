// Stage 05 — emit `cinematic.asset/v1` manifests, `cinematic.assembly/v1` descriptors and a
// flattened render plan.
//
// T36 wrote a local metadata format. T40 required the REAL core schemas instead, validated by the real
// core parser, so this stage emits exactly those documents and nothing else:
//
//   out/car/<name>.glb  + <name>.asset.json      one asset manifest per GLB, animation-envelope bounds
//   out/tank/<name>.glb + <name>.asset.json
//   out/assemblies/<id>.assembly.json            car and tank (the turret+gun is ONE asset now)
//   out/assemblies/render-plan-<vehicle>.json    flattened leaves for the Blender evidence renderer
//
// Clip indices are authored, not incidental: `spin`=0, `spin-reverse`=1, `drive-steer`=2,
// `drive-steer-reverse`=3, `steer`=4 for the car wheel; `spin`=0, `spin-reverse`=1 for tank running
// gear; `yaw`=0 and `pitch`=1 inside the combined turret+gun asset. Groups select the index, and every
// group is `play: false` because the runtime scrubs them from parameters.
//
// T51 turret+gun: the gun is geometry INSIDE tank-turret.glb, parented to the yaw node, so traverse
// carries it. A leaf may join exactly one animation group and a group selects one clip, so the one
// turret leaf selects clip 0 (yaw); the elevation clip is index 1 in the same file. Independent
// yaw+pitch scrubbing is not representable on a single leaf — that limitation is reported honestly
// below instead of being faked with a sibling gun placement that yaw could never carry.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/05-assembly.ts

import { basename, join } from 'node:path';
import { unlink } from 'node:fs/promises';
import type { Inspection } from '../src/inspect';
import { defaultOutputRoot, ensureDir, listFiles, readJson, writeJson } from '../src/io';
import type { AssemblyManifest, AssetManifest, ManifestAnimationState, RenderLeaf } from '../src/manifests';
import { flattenAssembly, identityTransform, makeAsset, yawFrame } from '../src/manifests';
import { matrixFromTrs, matrixTransformPoint } from '../src/math';

/** Component report entry written by the Blender stages. */
type BuildComponent = {
    id: string;
    label: string;
    assetFile: string;
    origin: string;
    pivot: number[];
    radiusMeters?: number;
    nodes: string[];
    clips: { id: string; index?: number; node: string; durationSeconds: number; loop: 'loop' | 'once' }[];
};

/** Instance report entry (placement facts straight from the authoring scripts). */
type BuildInstance = {
    id: string;
    component: string;
    parent: string | null;
    translation: [number, number, number];
    yawDegrees: number;
    scale: [number, number, number];
    spinDirection: 1 | -1;
    tags: string[];
};

/** Shape shared by car-build.json and tank-build.json. */
type BuildReport = { components: BuildComponent[]; instances: BuildInstance[] };

/** sources.lock.json shape (only the fields this stage reads). */
type SourcesLock = {
    verifiedAt: string;
    outputs: Record<string, { license: string; name: string; note: string }>;
    sources: { id: string; kind: string; page: string; license: string; author: string; sha256: string; bytes: number }[];
    evidence: { id: string; page: string; license: string; author: string; sha256: string }[];
};

/** Clone every component's shared animation state with an explicit clip index. */
function group(clip: number, speed = 1): ManifestAnimationState {
    // `play: false` everywhere: the vehicle is driven by parameters (speed, steer, traverse, elevation),
    // and the T40 finding was that autoplaying steer/yaw/pitch lets a loader show the asset mid-sweep.
    return { clip, play: false, repeat: true, speed };
}

/**
 * Union of the REST-pose bounds of every leaf, composed through its yaw-only placement.
 *
 * The assembly's resolved bounds come from each asset's declared (animation-envelope) AABB, which for
 * the combined turret+gun is an 11 m disc because traverse sweeps the barrel around the ring. That is
 * the truthful culling box, but it is not the vehicle's physical size, so the report carries both:
 * `rest` (this helper, composed from `inspection.bounds`) and `swept` (core's resolved envelope).
 */
function restEnvelope(
    leaves: RenderLeaf[],
    inspections: Map<string, Inspection>,
): { min: [number, number, number]; max: [number, number, number] } {
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const leaf of leaves) {
        const inspection = inspections.get(leaf.assetPath);
        const box = inspection?.bounds;
        if (!box) continue;
        const yaw = (leaf.transform.rotation_deg[1] * Math.PI) / 360;
        const rotation: [number, number, number, number] = [0, Math.sin(yaw), 0, Math.cos(yaw)];
        const matrix = matrixFromTrs(leaf.transform.translation, rotation, leaf.transform.scale);
        for (let corner = 0; corner < 8; corner++) {
            const point = matrixTransformPoint(matrix, [
                corner & 1 ? box.max[0] : box.min[0],
                corner & 2 ? box.max[1] : box.min[1],
                corner & 4 ? box.max[2] : box.min[2],
            ]);
            for (let axis = 0; axis < 3; axis++) {
                min[axis] = Math.min(min[axis], point[axis]);
                max[axis] = Math.max(max[axis], point[axis]);
            }
        }
    }
    return { min, max };
}

// Remove a file if it exists; stale manifests from a superseded schema iteration must not linger.
async function removeIfExists(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch {
        // absent is fine
    }
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    await ensureDir(join(root, 'out', 'assemblies'));

    // T51: the descriptor set changed shape (the nested turret+gun assembly and the separate gun asset
    // are gone). Stage 05 rewrites every manifest it owns, so any manifest left from a previous run is
    // stale — and a stale assembly that still references a removed asset makes the core resolver fail.
    // Clear the manifests and render plans before writing; GLBs belong to stages 02/04 and are untouched.
    for (const file of await listFiles(
        join(root, 'out', 'assemblies'),
        (path) => path.endsWith('.assembly.json') || basename(path).startsWith('render-plan-'),
    )) {
        await removeIfExists(file);
    }
    for (const vehicle of ['car', 'tank']) {
        for (const file of await listFiles(join(root, 'out', vehicle), (path) => path.endsWith('.asset.json'))) {
            await removeIfExists(file);
        }
    }

    const validation = await readJson<{ files: Inspection[] }>(join(root, 'report', 'validation.json'));
    const inspections = new Map(validation.files.map((inspection) => [inspection.file, inspection]));
    const lock = await readJson<SourcesLock>(join(root, 'sources.lock.json'));
    const carReport = await readJson<BuildReport>(join(root, 'report', 'car-build.json'));
    const tankReport = await readJson<BuildReport>(join(root, 'report', 'tank-build.json'));

    const sources = {
        car: lock.sources.find((source) => source.id === 'bmw-e30-m3-tinod2')!,
        tank: lock.sources.find((source) => source.id === 't34-85-lotnik-blockout')!,
        paint: lock.sources.find((source) => source.id === 'ambientcg-paint003')!,
        steel: lock.sources.find((source) => source.id === 'ambientcg-metalplates013')!,
        blender: lock.sources.find((source) => source.id === 'blender-4.5.18-linux-x64')!,
    };
    if (!sources.car || !sources.tank || !sources.paint || !sources.steel) {
        throw new Error('05: sources.lock.json is missing a required source record');
    }

    // --- assets ---------------------------------------------------------------
    const assets = new Map<string, AssetManifest>();
    const assemblies = new Map<string, AssemblyManifest>();
    const assetPaths = new Map<string, string>();
    const missing: string[] = [];

    const registerAsset = (options: {
        id: string;
        name: string;
        group: string;
        description: string;
        vehicle: 'car' | 'tank';
        component: BuildComponent;
        defaultClip: number | null;
        provenance: AssetManifest['provenance'];
    }): AssetManifest => {
        const directory = `Temp/t43/out/${options.vehicle}`;
        const uri = `${directory}/${options.component.assetFile}`;
        const inspection = inspections.get(uri);
        if (!inspection) {
            missing.push(uri);
            throw new Error(`05: no inspection for ${uri} — run stage 03 first`);
        }
        if (!inspection.boundsWithAnimation) throw new Error(`05: ${uri} has no animation-envelope bounds`);
        const manifest = makeAsset({
            id: options.id,
            name: options.name,
            group: options.group,
            description: options.description,
            // The GLB sits next to its manifest, so the URI is a plain file name (core rejects '..').
            uri: options.component.assetFile,
            bounds: inspection.boundsWithAnimation,
            defaultClip: options.defaultClip,
            provenance: options.provenance,
        });
        assets.set(manifest.id, manifest);
        assetPaths.set(manifest.id, uri);
        return manifest;
    };

    const carProvenance = {
        license: 'CC-BY-4.0',
        author: 'Martin Trafas (TinoD2)',
        url: 'https://sketchfab.com/3d-models/free-bmw-m3-e30-ac3c7013434e403e8faff87948caf422',
        attribution:
            'E30-style 1980s coupe derived from "[FREE] BMW M3 E30" by Martin Trafas (TinoD2), licensed CC BY 4.0. ' +
            'De-badged: BMW roundel colour and BMW lettering, the Firestone tyre wordmark/shield/size/safety text and ' +
            'the Brembo decal are removed from the base-colour AND normal maps; the bonnet/boot roundel relief is ' +
            'retained but repainted body paint, the wheel centre cap is a flat painted fill, and the M3 boot ' +
            'lettering geometry was deleted; brake disc/caliper textures replaced with CC0 ambientCG steel and an ' +
            'untextured caliper. BMW and M3 appear only as nominative reference to the modelled car; no affiliation ' +
            'or endorsement is implied.',
    };
    const tankProvenance = {
        license: 'CC0-1.0',
        author: 'noobscript tools/vehicle-authoring (authored)',
        url: 'https://opengameart.org/content/t-3485',
        attribution:
            'T-34/85-inspired modular blockout-plus authored procedurally from published dimensions; no third-party ' +
            'geometry copied. Released CC0 1.0. PBR materials: ambientCG Paint003 and MetalPlates013 (CC0, Lennart Demes). ' +
            'The CC0 OpenGameArt "t-34/85" blockout by Lotnik (file Rudy.blend) was consulted for proportions only.',
    };

    const carBody = carReport.components.find((component) => component.id === 'car-body')!;
    const carWheel = carReport.components.find((component) => component.id === 'car-wheel')!;
    registerAsset({
        id: 'asset.car.body',
        name: 'E30-style coupe body shell (de-badged)',
        group: 'vehicles',
        description: 'Body, glass, lamps and interior. Static component; origin at ground centre.',
        vehicle: 'car',
        component: carBody,
        defaultClip: null,
        provenance: carProvenance,
    });
    registerAsset({
        id: 'asset.car.wheel',
        name: 'Wheel assembly (rim, tyre, disc, caliper)',
        group: 'vehicles',
        description:
            'Clips by index: 0 spin, 1 spin-reverse, 2 drive-steer (roll + steer), 3 drive-steer-reverse, 4 steer. ' +
            'Origin at the axle centre; bounds are the animation envelope.',
        vehicle: 'car',
        component: carWheel,
        defaultClip: 0,
        provenance: carProvenance,
    });

    const tankAsset = (options: {
        id: string;
        name: string;
        description: string;
        componentId: string;
        defaultClip: number | null;
    }): void => {
        const component = tankReport.components.find((candidate) => candidate.id === options.componentId)!;
        registerAsset({
            id: options.id,
            name: options.name,
            group: 'vehicles',
            description: options.description,
            vehicle: 'tank',
            component,
            defaultClip: options.defaultClip,
            provenance: tankProvenance,
        });
    };
    tankAsset({
        id: 'asset.tank.hull',
        name: 'T-34/85-inspired hull',
        description: 'Hull, sponsons, fenders, engine deck, fittings. Origin at ground centre.',
        componentId: 'tank-hull',
        defaultClip: null,
    });
    tankAsset({
        id: 'asset.tank.turret',
        name: 'T-34/85-inspired cast turret with 85 mm-class gun (combined)',
        description:
            'Turret shell, cupola, hatches, stowage, aerial AND the gun (mantlet, recoil sleeve, barrel), the gun ' +
            'parented under the yaw node so traverse carries it. Clip 0 = yaw (full 360 deg traverse), clip 1 = ' +
            'pitch (elevation/depression). Elevation is a NEGATIVE rotation about the component +X axis (measured: ' +
            'muzzle highest at quaternion X -20 deg, lowest at +6 deg), because the barrel points +Z. Origin at the ring plane.',
        componentId: 'tank-turret',
        defaultClip: 0,
    });
    tankAsset({
        id: 'asset.tank.road-wheel',
        name: 'Road wheel (rubber-tyred, spoked)',
        description: 'Clips by index: 0 spin, 1 spin-reverse. Origin at the axle.',
        componentId: 'tank-road-wheel',
        defaultClip: 0,
    });
    tankAsset({
        id: 'asset.tank.sprocket',
        name: 'Drive sprocket',
        description: 'Clips by index: 0 spin, 1 spin-reverse. Origin at the axle.',
        componentId: 'tank-sprocket',
        defaultClip: 0,
    });
    tankAsset({
        id: 'asset.tank.idler',
        name: 'Idler wheel',
        description: 'Clips by index: 0 spin, 1 spin-reverse. Origin at the axle.',
        componentId: 'tank-idler',
        defaultClip: 0,
    });
    tankAsset({
        id: 'asset.tank.track',
        name: 'Track run (static)',
        description: 'Static track band; track motion is a documented limitation of this asset.',
        componentId: 'tank-track',
        defaultClip: null,
    });

    // --- assemblies -----------------------------------------------------------
    // CAR: one wheel asset referenced four times. Left-side leaves are yawed 180 degrees, so they read
    // the reverse clip; front leaves read the combined roll+steer clip.
    const carAssembly: AssemblyManifest = {
        schema: 'cinematic.assembly/v1',
        id: 'vehicle.car.e30-style',
        name: 'E30-style 1980s coupe (modular, de-badged)',
        group: 'vehicles',
        description:
            'Body plus one wheel asset referenced four times. Groups are parameter-scrubbed (play=false): ' +
            'front-left drive-steer-reverse, front-right drive-steer, rear-left spin-reverse, rear-right spin.',
        root: { transform: identityTransform(), controllable: true },
        animation_groups: {
            'wheel-front-left': group(3),
            'wheel-front-right': group(2),
            'wheel-rear-left': group(1),
            'wheel-rear-right': group(0),
        },
        components: [
            { name: 'body', asset: 'asset.car.body', transform: identityTransform() },
            {
                name: 'wheel-front-left',
                asset: 'asset.car.wheel',
                transform: yawFrame([0.697, 0.312, 1.35], 180),
                animation_group: 'wheel-front-left',
            },
            {
                name: 'wheel-front-right',
                asset: 'asset.car.wheel',
                transform: yawFrame([-0.697, 0.312, 1.35], 0),
                animation_group: 'wheel-front-right',
            },
            {
                name: 'wheel-rear-left',
                asset: 'asset.car.wheel',
                transform: yawFrame([0.709, 0.312, -1.241], 180),
                animation_group: 'wheel-rear-left',
            },
            {
                name: 'wheel-rear-right',
                asset: 'asset.car.wheel',
                transform: yawFrame([-0.709, 0.312, -1.241], 0),
                animation_group: 'wheel-rear-right',
            },
        ],
    };
    assemblies.set(carAssembly.id, carAssembly);

    // TANK: the turret+gun is ONE leaf. T47 blocked the previous nested assembly because it resolved
    // the turret and gun as sibling leaves: the turret's yaw clip rotates only the turret shell, while
    // the gun's static assembly transform stays put. Putting the gun inside the turret GLB under the
    // yaw node is the only content-only fix the schema allows.
    const tankComponents: AssemblyManifest['components'] = [
        { name: 'hull', asset: 'asset.tank.hull' },
        // Ring plane: 1.47 m above ground, 0.35 m forward of hull centre. One group, clip 0 = yaw.
        { name: 'turret', asset: 'asset.tank.turret', transform: yawFrame([0, 1.47, 0.35], 0), animation_group: 'turret' },
    ];
    const roadWheelZ = [1.6, 0.88, 0.16, -0.56, -1.28];
    for (const side of [
        { name: 'left', x: 1.25, yaw: 180, group: 'road-wheels-left' },
        { name: 'right', x: -1.25, yaw: 0, group: 'road-wheels-right' },
    ]) {
        roadWheelZ.forEach((z, index) => {
            tankComponents.push({
                name: `road-wheel-${side.name}-${index + 1}`,
                asset: 'asset.tank.road-wheel',
                transform: yawFrame([side.x, 0.415, z], side.yaw),
                animation_group: side.group,
            });
        });
        tankComponents.push({
            name: `sprocket-${side.name}`,
            asset: 'asset.tank.sprocket',
            transform: yawFrame([side.x, 0.62, -2.55], side.yaw),
            animation_group: `sprockets-${side.name}`,
        });
        tankComponents.push({
            name: `idler-${side.name}`,
            asset: 'asset.tank.idler',
            transform: yawFrame([side.x, 0.55, 2.55], side.yaw),
            animation_group: `idlers-${side.name}`,
        });
        tankComponents.push({
            name: `track-${side.name}`,
            asset: 'asset.tank.track',
            transform: yawFrame([side.x, 0, 0], side.yaw),
        });
    }
    const tankAssembly: AssemblyManifest = {
        schema: 'cinematic.assembly/v1',
        id: 'vehicle.tank.t34-85-inspired',
        name: 'T-34/85-inspired tank (modular running gear, authored)',
        group: 'vehicles',
        description:
            'Authored hard-surface blockout-plus: one road-wheel asset referenced ten times, one track asset twice, ' +
            'and one combined turret+gun asset whose gun is a child of the yaw node. All groups are parameter-scrubbed ' +
            '(play=false). Track bands are static.',
        root: { transform: identityTransform(), controllable: true },
        animation_groups: {
            // `turret` selects clip 0 (yaw). The elevation clip is index 1 in the same GLB; see the
            // parameters/limitations block below for why a second group cannot drive it.
            turret: group(0),
            'road-wheels-left': group(1),
            'road-wheels-right': group(0),
            'sprockets-left': group(1),
            'sprockets-right': group(0),
            'idlers-left': group(1),
            'idlers-right': group(0),
        },
        components: tankComponents,
    };
    assemblies.set(tankAssembly.id, tankAssembly);

    // --- write manifests + render plans ---------------------------------------
    for (const asset of assets.values()) {
        const vehicle = asset.id.includes('.car.') ? 'car' : 'tank';
        await writeJson(join(root, 'out', vehicle, `${asset.id.split('.').pop()}.asset.json`), asset);
    }
    for (const assembly of assemblies.values()) {
        await writeJson(join(root, 'out', 'assemblies', `${assembly.id}.assembly.json`), assembly);
    }

    const library = { assets, assemblies, assetPaths };
    const renderPlans: Record<string, RenderLeaf[]> = {
        car: flattenAssembly(library, carAssembly.id),
        tank: flattenAssembly(library, tankAssembly.id),
    };
    // Clip tables per asset so the evidence renderer can pose a specific clip index without importing
    // the whole assembly or re-deriving the clip order.
    const assetClips: Record<string, { index: number; name: string; duration: number }[]> = {};
    for (const leaf of [...renderPlans.car, ...renderPlans.tank]) {
        if (assetClips[leaf.assetPath]) continue;
        const inspection = inspections.get(leaf.assetPath);
        assetClips[leaf.assetPath] = (inspection?.animations ?? []).map((animation) => ({
            index: animation.index,
            name: animation.name,
            duration: Number(animation.duration.toFixed(3)),
        }));
    }
    for (const [vehicle, leaves] of Object.entries(renderPlans)) {
        await writeJson(join(root, 'out', 'assemblies', `render-plan-${vehicle}.json`), {
            generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/05-assembly.ts',
            assembly: vehicle === 'car' ? carAssembly.id : tankAssembly.id,
            assetClips,
            leaves,
        });
    }

    // Parameter binding documentation: the shipped schema has no parameters field, so the mapping from
    // runtime parameter to group/clip lives here and in ATTRIBUTION.md.
    const report = {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/05-assembly.ts',
        verifiedAt: lock.verifiedAt,
        assetCount: assets.size,
        assemblyCount: assemblies.size,
        assets: [...assets.values()].map((asset) => ({
            id: asset.id,
            uri: asset.source.uri,
            bounds: asset.bounds,
            defaultClip: asset.source.animation?.clip ?? null,
        })),
        assemblies: [...assemblies.values()].map((assembly) => ({
            id: assembly.id,
            components: assembly.components.length,
            groups: Object.entries(assembly.animation_groups ?? {}).map(([name, state]) => `${name}→clip ${state.clip}`),
        })),
        renderPlans: Object.fromEntries(
            Object.entries(renderPlans).map(([vehicle, leaves]) => [vehicle, { leaves: leaves.length }]),
        ),
        // Rest-pose envelope composed from the assets' REST bounds; the swept envelope (what core
        // resolves from the declared animation envelopes) is reported by `07-verify.ts`. The combined
        // turret's swept box is an 11 m disc, so the two numbers must be read together.
        restEnvelopes: Object.fromEntries(
            Object.entries(renderPlans).map(([vehicle, leaves]) => [vehicle, restEnvelope(leaves, inspections)]),
        ),
        parameters: [
            { id: 'speed', unit: 'm/s', groups: ['wheel-*', 'road-wheels-*', 'sprockets-*', 'idlers-*'], mapping: 'clip play rate = speed / (2π·radius); clip 0 right side, clip 1 (spin-reverse) left side' },
            { id: 'steer', unit: 'degrees', groups: ['wheel-front-*'], mapping: 'combined drive-steer clips sweep −20..+20 deg while rolling; the pure steer clip (index 4) is available for parked steering' },
            { id: 'turretYaw', unit: 'degrees', groups: ['turret'], mapping: 'clip 0 is a 360.00 deg monotonic traverse in 8 s over 193 exported keys (measured: report/validation.json sweptKeyDegrees = 360)' },
            {
                id: 'gunPitch',
                unit: 'degrees',
                groups: ['turret'],
                clip: 1,
                mapping:
                    'clip 1 sweeps 0 → 20 (elevation; quaternion X −20 deg) → −6 (depression; X +6) → 0 over 3 s. ' +
                    'Selecting clip 1 on the turret group gives elevation with the turret parked; simultaneous traverse+elevation is NOT representable on one leaf.',
            },
        ],
        limitations: [
            'No autoplay: every animation group is play=false and must be driven by the runtime.',
            'A leaf can join exactly one group, so front wheels use the combined drive-steer clip rather than separate spin+steer groups.',
            'A leaf can join exactly one clip, so the combined turret+gun leaf scrubs traverse (clip 0) by default; elevation is clip 1 in the same GLB and cannot be scrubbed at the same time. Yaw DOES carry the gun (the gun is a child of the yaw node).',
            'Track motion is not animated; track bands are static geometry.',
            'The car has no separate door/bonnet components (source shell is one mesh).',
            'The tank is an authored blockout-plus, not a scan; see ATTRIBUTION.md for measured dimensions.',
            // T65: T55d found these facts lived only in knowledge.md / a gross VRAM sum, not in the
            // public record. They are reported here so every consumer sees the same limitations.
            'The wire-spoke rim is source geometry: at close range the thin spokes alias and overlap (a render sampling/geometry property, not a texture defect); the rim was not redesigned.',
            'Texture VRAM is 80.33 MiB gross if each of the 8 GLBs uploads its own embedded images; 24.00 MiB of that is byte-identical steel/paint content duplicated across files (car-wheel/tank running gear share the steel set; tank hull/turret share the paint set), so unique content is 56.33 MiB.',
            'One shipped base-colour tyre band (rows 1140-1620) retains 0.0196 column spread at its edge (the matching normal band 0.0189), below the 0.03 gate; the bands are near-constant, not exact constant fills.',
            'Yaw orbit radii: the gun node origin (trunnion) sits 0.55 m from the yaw axis; the carried gun vertices orbit with a 0.51 m centroid radius. 0.55 m is the node-origin distance, not the vertex centroid.',
            'The pitch strip evidence is rendered in the canonical glTF rest basis: frame 0 with the yaw track muted evaluates to identity, so the turret body is unrotated in every pitch frame and only the gun elevation channel moves.',
        ],
    };
    await writeJson(join(root, 'report', 'manifest-report.json'), report);
    console.log(`[05] ${assets.size} asset manifest(s), ${assemblies.size} assembly descriptor(s)`);
    for (const assembly of assemblies.values()) {
        const leaves = flattenAssembly(library, assembly.id);
        console.log(`     ${assembly.id}: ${assembly.components.length} components → ${leaves.length} leaf/leaves`);
    }
    console.log(`[05] render plans: car=${renderPlans.car.length}, tank=${renderPlans.tank.length} leaves`);
    void sources;
}

await main();
