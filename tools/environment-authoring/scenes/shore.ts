/**
 * Shore scene recipe — Pfeiffer Beach, Big Sur (California).
 *
 * T45/T52 rework of the T38 shore:
 *   - P0-5: grey coastal limestone (`marble_cliff_01`) replaces the green
 *     `rocky_terrain_02` (and the brown-green `coast_land_rocks_01`) on the escarpment;
 *     sand (`coast_sand_01`) keeps the waterline. The terrain border is skirted, the
 *     water cut is noise-curved, the cut edge is dropped 0.4 m below the waterline and
 *     blended into a dry beach (0.35 m lift) over 6 m, and the preview water passes
 *     under the beach so its own edge is never the waterline. The scanned `coastal_cliff_01`
 *     wall strip is NOT shipped: a 92 x 10 m Y-up scan cannot be stood on its face as
 *     the DEM wall without geometry authoring (both orientations rendered as a dark
 *     slab), so the escarpment is the grey DEM rock band, which the review allowed as
 *     the alternative.
 *   - P0-5 pier: authored from *sections* of `modular_wooden_pier` — five deck sections
 *     along the approach plus two T-head sections — instead of one join of every
 *     modular piece (the T38 19 m scaffold with a broken joint).
 *   - P0-3: no 2 K in this scene: the nearest hero (the 28 m offshore rock shelf) is
 *     still outside close-up range, so every set is 1 K and scatter is 512.
 *   - P0-1: the descriptor is canonical; water surface/shelf/pier are authored at the
 *     measured waterline (scene y = 0, DEM sea surface is the datum).
 */

import type { SceneRecipe } from '../lib/scene';

export const shoreScene: SceneRecipe = {
    id: 'shore-pfeiffer',
    title: 'Shore — Pfeiffer Beach cliff-backed cove',
    anchor: {
        place: 'Pfeiffer Beach, Big Sur, California, USA',
        lat: 36.2351,
        lon: -121.8148,
        rationale:
            'Sand beach backed by a steep cliff wall with rock shelves offshore; the Poly Haven "Smugglers Cove" scans were captured on this coastline, so DEM relief and scanned hero geometry describe the same geology.'
    },
    terrain: {
        heightmap: {
            lat: 36.2351,
            lon: -121.8148,
            sizeMeters: [200, 200],
            // 513 posts over 200 m = 0.39 m spacing (the heightmap grid must be 2^n+1):
            // finer than T45's 0.78 m so the jittered shoreline is a curve, not a
            // staircase of 0.8 m cells.
            resolution: 513,
            zoom: 15,
            // Scene y = 0 is the authored waterline, set 0.25 m ABOVE the tile's mean
            // beach surface: the 5 m DEM beach sits at -0.1..+0.1 m with datum 1.25,
            // which left a wide below-sea-level sand flat that the preview water could
            // only cover as a plateau (T52 shore). 1.0 m puts the dry beach at +0.1..0.3.
            datumMeters: 1.0,
            // Beach micro-relief only; 0.3 m on a 0.39 m grid keeps the sand readable
            // without inventing rock spikes the DEM does not have.
            detail: { amplitudeMeters: 0.3, octaves: 4, seed: 3801 }
        },
        waterSurface: 0,
        // NO elevation cut. Cutting at -0.8 as well as at the shoreline plane perforated
        // the beach into atoll fragments (the first T45 shore render): procedural detail
        // pushes patches of the flat beach below any level close to the waterline. The
        // plane cut below is the only coast edge.
        waterPlane: {
            point: [-34, 0, 0],
            normal: [1, 0, 0],
            // Drop the cut edge 0.4 m below the water surface and blend it into the
            // natural beach over 6 m. The terrain edge + 8 m skirt are then always
            // underwater, and the visible waterline is where the blended ramp crosses
            // y = 0 (a curved line), not a ruler-straight stone step. The T45 approach
            // (raise the beach into a 0.9 m bank, stop the water at the cut) left a
            // 0.9 m stone lip and flooded every DEM dip when the plane overlapped.
            dropMeters: 0.4,
            dropRangeMeters: 6,
            liftMeters: 0.35,
            note: 'Authored shoreline: this 5 m DEM reads the beach and the sea surface within ~0.6 m of each other, so the water domain is cut 34 m west of the origin instead of by elevation.'
        },
        // 18° on the smoothed-normal slope: the beach is 1–8° so it stays sand, while
        // the near-vertical wall base is rock. The override is floored at the sand-band
        // top (3 m, see slopeOverrideMinHeightMeters): without the floor, the 0.3 m
        // beach micro-relief crosses 18° on its own and the old build painted 35,078
        // marble faces below the sand band, 24,876 of them flat wall-projected strips
        // across the beach (T56 blocker 2).
        steepRockAboveDeg: 18,
        slopeOverrideMinHeightMeters: 3.0,
        skirtMeters: 8,
        macroVariationMeters: 46,
        // 1.2 m shoreline curvature only (the water cut), NOT a material boundary:
        // a signed band jitter pushed rock below the sand band. The material boundary
        // is the upward-only fringe below, which can never move an upper band down.
        bandJitterMeters: 1.2,
        bandFringeMeters: 1.2,
        bandBlendMeters: 0,
        // T57c gates measured from the shipped GLB: no rock on the beach, and no flat
        // rock faces anywhere in the sand band (the "zebra" artefact was flat faces,
        // not steep ones).
        bandGates: [
            {
                material: 'shore-rock',
                minFaceHeightMeters: 2.9,
                maxFlatFacesBelow: { heightMeters: 3.0, slopeDeg: 12, maxCount: 0 }
            },
            { material: 'shore-sand', maxFaceHeightMeters: 4.6 }
        ],
        materials: [
            {
                // Pure sand. `coast_sand_rocks_02` is a pebble/algae mix and read as a
                // green mud bank on the whole beach (T42: green cliff material); sand and
                // rock are now separate sets.
                polyhavenId: 'coast_sand_01',
                material: 'shore-sand',
                maps: ['Diffuse', 'nor_gl', 'arm'],
                resolution: '1k',
                tilingMeters: 3.5,
                // Sand up to 3 m: the measured beach top is 1.8 m and the 1.2 m fringe
                // adds sand above that, so the waterline, dry sand and the first bank
                // are one material. The old 0.7 m top cut the beach in half.
                elevationBand: [-3, 3.0]
            },
            {
                // Grey coastal limestone: `marble_cliff_01` is a fractured pale grey
                // limestone scan, not the lichen-green coastal rock the T42 review
                // rejected. 14 m tiles keep the fracture blocks readable on a 117 m wall.
                // Projection is charted planar (T69): the old whole-band wall projection
                // collapsed v on flat faces (vertical zebra); the T57c per-vertex basis
                // caused UV jumps. Flat faces use top-down and steep faces use fixed
                // slope-sector charts with split vertices.
                polyhavenId: 'marble_cliff_01',
                material: 'shore-rock',
                maps: ['Diffuse', 'nor_gl', 'arm'],
                resolution: '1k',
                tilingMeters: 14,
                elevationBand: [3.0, 400]
            }
        ]
    },
    ibl: {
        hdriId: 'secluded_beach',
        resolution: '4k',
        sunAzimuthDeg: 235,
        sunElevationDeg: 32,
        note: 'Coastal afternoon sun from the south-west. Authored 235°/32° vs measured HDRI 231.11°/31.94° = 3.89° azimuth / 0.06° elevation, inside the 5° gate. Evidence renders light the scene with this HDRI; the runtime applies one shared prefiltered studio IBL pair with an analytic gradient fallback, not this scene\'s HDRI, plus the authored sun/SH values.'
    },
    assets: [
        {
            polyhavenId: 'coast_rocks_01',
            component: 'shore-rock-shelf',
            role: 'hero',
            targetTriangles: 160_000,
            // 28 m offshore: 1 K is enough at this distance; the 2 K policy is reserved
            // for surfaces a player can actually stand next to.
            textureTier: 1024,
            placements: [
                // Native size is 59.5 x 42.5 m. At scale 0.45 the reef is 27 x 19 m,
                // 28 m offshore with its crown ~0.4 m above the waterline: visible as a
                // wave-cut shelf instead of the dark sliver the T45 0.3 scale produced.
                { x: -62, z: -18, yOffset: -1.0, rotationYDeg: 24, scale: 0.45, note: 'wave-cut rock shelf, 28 m offshore, crown 0.4 m above the waterline' }
            ]
        },
        {
            polyhavenId: 'coast_rocks_05',
            component: 'shore-rock-cluster',
            role: 'prop',
            targetTriangles: 60_000,
            textureTier: 1024,
            placements: [
                { x: -45, z: 40, yOffset: -0.35, rotationYDeg: 128, scale: 1.0, note: 'rock cluster at the north water edge' },
                { x: -40, z: -55, yOffset: -0.3, rotationYDeg: 301, scale: 0.9, note: 'rock cluster at the south water edge' }
            ]
        },
        {
            polyhavenId: 'coast_land_rocks_02',
            component: 'shore-rock-run',
            role: 'hero',
            targetTriangles: 90_000,
            textureTier: 1024,
            placements: [{ x: -38, z: -46, yOffset: -0.25, rotationYDeg: 24, scale: 1.0, note: 'rock run between beach and shelf' }]
        },
        {
            polyhavenId: 'sand_rocks_small_01',
            component: 'shore-pebble-cluster',
            role: 'prop',
            targetTriangles: 60_000,
            textureTier: 1024,
            placements: [
                { x: -24, z: 6, yOffset: -0.05, rotationYDeg: 41, scale: 1.2, note: 'pebble bank on the dry sand' },
                { x: -17, z: 30, yOffset: -0.05, rotationYDeg: -70, scale: 1.0, note: 'second pebble bank' }
            ]
        },
        {
            polyhavenId: 'sand_rocks_small_01',
            component: 'shore-pebbles-scatter',
            role: 'vegetation',
            targetTriangles: 900,
            textureTier: 512,
            scatter: {
                count: 24,
                seed: 38011,
                area: { minX: -30, maxX: 6, minZ: -60, maxZ: 60 },
                scale: { min: 0.25, max: 0.6 },
                maxSlopeDeg: 14,
                minHeight: 0.15,
                maxHeight: 4,
                minSpacingMeters: 3.4,
                clear: { x: -31, z: -42, radiusMeters: 6 }
            }
        },
        {
            polyhavenId: 'dead_tree_trunk',
            component: 'shore-driftwood',
            role: 'prop',
            targetTriangles: 14_000,
            textureTier: 512,
            placements: [
                { x: -16, z: -16, yOffset: 0.05, rotationYDeg: 18, scale: 1.1, note: 'driftwood above the tide line' },
                // The second log used to sit at (-6, 40), which the heightmap puts at 18 m
                // up the inland cliff — not a beach. (-20, 44) is 0.51 m on the dry sand.
                { x: -20, z: 44, yOffset: 0.05, rotationYDeg: 96, scale: 0.9, note: 'second log on the dry beach' }
            ]
        },
        {
            // Pier: FIVE complete modular sections along the approach plus a TWO-section
            // T-head. A `section_*` object is planks + posts together (the source's
            // separate `poles` object is a spare cluster — adding it at the same joints
            // double-stacked the posts, the T38 "broken join"). Sections are 3.39 m along
            // their local Y, so yaw 90 lays them along X and consecutive placements are
            // 3.39 m apart; the T-head sections keep yaw 0, so their 3.39 m run along Z.
            // The GLB is grounded at its lowest point (post tips), so absoluteY -3.0 puts
            // the deck walking surface ~0.8 m above the waterline with the posts submerged.
            polyhavenId: 'modular_wooden_pier',
            component: 'shore-pier-deck',
            role: 'prop',
            targetTriangles: 11_000,
            textureTier: 1024,
            variantPattern: 'section_02',
            placements: [
                { x: -33.0, z: 8, absoluteY: -3.0, rotationYDeg: 90, scale: 1, note: 'pier section 1, beach end' },
                { x: -36.39, z: 8, absoluteY: -3.0, rotationYDeg: 90, scale: 1, note: 'pier section 2' },
                { x: -39.78, z: 8, absoluteY: -3.0, rotationYDeg: 90, scale: 1, note: 'pier section 3' },
                { x: -43.17, z: 8, absoluteY: -3.0, rotationYDeg: 90, scale: 1, note: 'pier section 4' },
                { x: -46.56, z: 8, absoluteY: -3.0, rotationYDeg: 90, scale: 1, note: 'pier section 5, sea end' },
                { x: -49.95, z: 6.3, absoluteY: -3.0, rotationYDeg: 0, scale: 1, note: 'T-head, south arm' },
                { x: -49.95, z: 9.7, absoluteY: -3.0, rotationYDeg: 0, scale: 1, note: 'T-head, north arm' }
            ]
        },
        {
            polyhavenId: 'grass_medium_01',
            component: 'shore-dune-grass',
            role: 'vegetation',
            targetTriangles: 320,
            textureTier: 512,
            alphaMode: 'MASK',
            variantPattern: 'tall_a',
            scatter: {
                // Dune grass lives on the narrow sand strip; the first pass asked for 16
                // at 20° / 0.4–5 m and only placed 11, so the band and spacing are relaxed
                // until the deterministic generator can satisfy the count (it fails loudly
                // instead of shipping a short scatter).
                count: 40,
                seed: 38021,
                area: { minX: -30, maxX: 4, minZ: -34, maxZ: 64 },
                scale: { min: 0.7, max: 1.35 },
                maxSlopeDeg: 30,
                minHeight: 0.25,
                maxHeight: 7,
                minSpacingMeters: 3.2,
                clear: { x: -31, z: -42, radiusMeters: 6 }
            }
        },
        {
            polyhavenId: 'fern_02',
            component: 'shore-fern',
            role: 'vegetation',
            targetTriangles: 2_000,
            textureTier: 512,
            alphaMode: 'MASK',
            variantPattern: 'fern_02_a',
            scatter: {
                count: 18,
                seed: 38031,
                // The dry beach is only 0.3-1 m above the datum, so the original 0.6 m
                // floor rejected most of the strip: 0.3-8 m keeps the ferns above the
                // waterline and the wider area gives the generator room.
                area: { minX: -20, maxX: 10, minZ: -14, maxZ: 80 },
                scale: { min: 0.8, max: 1.4 },
                maxSlopeDeg: 28,
                minHeight: 0.3,
                maxHeight: 8,
                minSpacingMeters: 4,
                clear: { x: -31, z: -42, radiusMeters: 6 }
            }
        },
        {
            polyhavenId: 'shrub_01',
            component: 'shore-shrub',
            role: 'vegetation',
            targetTriangles: 420,
            textureTier: 512,
            alphaMode: 'MASK',
            scatter: {
                count: 14,
                seed: 38041,
                // Same dry-beach band as the fern (the beach is 0.3-1 m above the datum).
                area: { minX: -20, maxX: 10, minZ: -14, maxZ: 70 },
                scale: { min: 0.8, max: 1.5 },
                maxSlopeDeg: 26,
                minHeight: 0.3,
                maxHeight: 8,
                minSpacingMeters: 4,
                clear: { x: -31, z: -42, radiusMeters: 6 }
            }
        }
    ],
    camera: {
        // Eye-level stands on the dry beach at (-25,-42), 1.7 m above
        // the sand, looking north along the beach at (-2,26): water and the shelf on the
        // left, the pier at 90 m, the limestone headland on the right. The T52 first
        // pass stood at (-30,-34) aimed NE and filled the frame with the cliff wall.
        azimuthsDeg: [150, 210, 250],
        eyeHeightMeters: 1.7,
        eyeLevel: { position: [-25, -42], target: [-2, 26], pitchDeg: -1 },
        orbitCenter: [-8, 0],
        // Orbits sit over the water (west) looking east at the cove; 120/170/230 m out
        // is the whole beach/cliff/shelf composition, not a wall close-up.
        clearanceMeters: 20,
        distanceFactors: [0.6, 0.85, 1.15],
        pitchDeg: [14, 10, 6]
    },
    budget: {
        targetTriangles: 1_050_000,
        maxTriangles: 1_500_000,
        // Sand + limestone terrain sets, 1 K hero/props, 512 scatter.
        maxVramBytes: 256 * 1024 * 1024,
        maxTextureEdge: 1024,
        // Every GLB carries its own sand/limestone copies; no two components share an
        // image payload, so any cross-GLB duplicate is a regression here.
        maxDuplicateImages: 0,
        maxDuplicateVramBytes: 0
    },
    notes: [
        'The water surface, foam and wave motion are runtime work; the evidence renders add a Blender-only preview plane (marked previewWater in render.json and excluded from promotion evidence). It is not shipped geometry.',
        'Props are authored against the measured waterline (scene y = 0): shelf crown +0.4 m, rock clusters at -0.3, pier deck +0.8 m with post tips at -3.0, driftwood on the dry sand.',
        'The escarpment is the grey DEM limestone band; the scanned coastal_cliff_01 wall is not shipped because a 92 x 10 m Y-up scan cannot be re-oriented as the DEM wall without geometry authoring.',
        'T57c terrain: sand band [-3, 3] with an upward-only 1.2 m fringe, slope override floored at 3 m, charted planar UVs with a zero-face non-skirt seam gate (T69). The beach gate requires zero rock faces below 2.9 m and zero flat rock faces in the sand band.'
    ]
};
