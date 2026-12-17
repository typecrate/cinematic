/**
 * Forest scene recipe — Sol Duc conifer slope (Olympic National Park, WA).
 *
 * T45 rework of the T38 forest:
 *   - P0-2: the two conifer archetypes ship as **baked canopy card trees**: the trunk
 *     and branch geometry is kept as scanned and the needle cluster is replaced by
 *     4–10 crossed alpha-MASK cards cut from an atlas baked off the source needles.
 *     A measured 10–20 k (even 200 k) collapse of `fir_tree_01` deletes the needles,
 *     so real needle geometry cannot produce a conifer at this budget. Four near hero
 *     conifers (2 fir + 2 pine) keep their complete scanned woody subset (~110 k
 *     triangles each — the 150–200 k request is above what the source woody geometry
 *     contains) and 10 cards; background trees are ~1.8 k woody + 4 cards.
 *   - P0-3: hero conifers 1 K bark + 1 K atlas, background card trees 512 bark +
 *     512 atlas.
 *   - P0-5: real leaf-litter floor (`leaves_forest_ground`) instead of the gravel-like
 *     `forest_ground_04`, detail amplitude 0.15 m on a 0.43 m grid (was 0.9 m), grey
 *     rock for steep faces, skirted border. T57c: the rock band is slope-assigned
 *     (`marble_cliff_01`, faces steeper than 26°) instead of a 40 m elevation band,
 *     because that boundary drew a straight diagonal seam across the slope (T56
 *     blocker 4).
 *   - datum: the T38 tile datum (933.2 m) left the whole scene floating 13 m above
 *     y = 0; it is now the tile's real minimum (946.67 m), so terrain starts at 0.
 */

import type { SceneRecipe } from '../lib/scene';

export const forestScene: SceneRecipe = {
    id: 'forest-solduc',
    title: 'Forest — Sol Duc conifer slope',
    anchor: {
        place: 'Sol Duc valley, Olympic National Park, Washington, USA',
        lat: 47.947,
        lon: -123.862,
        rationale:
            'Temperate rainforest conifer slope with ~55 m of relief across 110 m; the Poly Haven "Pine Forest" collection (fir, pine, stump, dead trunk, fern) is authored for this biome.'
    },
    terrain: {
        heightmap: {
            lat: 47.947,
            lon: -123.862,
            sizeMeters: [110, 110],
            // 257 posts over 110 m = 0.43 m spacing, 131,072 triangles.
            resolution: 257,
            zoom: 15,
            // Tile minimum: scene y = 0 is the valley floor, not a floating datum.
            datumMeters: 946.67,
            // Fine forest-floor relief only: the T38 0.9 m amplitude on a 0.43 m grid
            // produced metre-scale spikes that read as noise, not ground.
            detail: { amplitudeMeters: 0.15, octaves: 4, seed: 3811 }
        },
        steepRockAboveDeg: 26,
        skirtMeters: 6,
        macroVariationMeters: 34,
        // No elevation boundary and no shoreline: the forest rock band is slope-assigned
        // (T57c). Its old 40 m contour read as a straight diagonal across this uniform
        // 20° slope (T56 blocker 4); rock now follows the steeper cut-bank faces, which
        // is also where a grey cliff texture belongs.
        bandJitterMeters: 0,
        bandFringeMeters: 0,
        bandBlendMeters: 0,
        bandGates: [
            {
                // Slope-assigned: every rock face must actually be steep. The 3 % share
                // absorbs smooth-normal averaging across the band edge (a quad whose
                // neighbours are gentle reads a few degrees flatter than its own normal).
                material: 'forest-rock',
                minFaceSlopeDeg: 20,
                maxSlopeViolationShare: 0.03
            }
        ],
        materials: [
            {
                // Forest Ground 01 (forrest_ground_01): dry grass, leaf litter, twigs and
                // mossy soil in one scan — the T42 ask. It replaces leaves_forest_ground,
                // whose high-contrast orange leaves read as gravel at 10–30 m in the T52
                // eye-level still. 4 m tiles keep the detail legible without speckle.
                polyhavenId: 'forrest_ground_01',
                material: 'forest-floor-leaves',
                maps: ['Diffuse', 'nor_gl', 'arm'],
                resolution: '1k',
                tilingMeters: 4,
                // The elevation chain has one band: the whole forest floor. The chain's
                // high bound is deliberately above the tile's 55 m so no face falls
                // outside it (the old rock band started at 40 m and drew the seam).
                elevationBand: [-20, 400]
            },
            {
                // Grey limestone cliff scan (`marble_cliff_01`) replaces the mossy
                // `rocky_terrain_03` set, whose diffuse measures 0.64 HSV saturation with
                // a near-zero blue channel — a green-brown moss, not grey rock (T56
                // blocker 4). Marble Cliff 01 is the greyest locked set (HSV saturation
                // 0.33) and reads as exposed cut-bank limestone at 7 m tiles.
                polyhavenId: 'marble_cliff_01',
                material: 'forest-rock',
                maps: ['Diffuse', 'nor_gl', 'arm'],
                resolution: '1k',
                tilingMeters: 7,
                // Report range only: `assignment: slope` keeps this band out of the
                // elevation chain, so it is used only on faces steeper than 26°.
                elevationBand: [0, 400],
                assignment: 'slope'
            }
        ]
    },
    ibl: {
        hdriId: 'forest_slope',
        resolution: '4k',
        // Aligned to the measured HDRI sun (216.34° / 41.15°) instead of the old
        // 120° / 46° guess: the evidence render adds a sun lamp next to the HDRI, so a
        // 96° mismatch lit the stand from two directions (T56 blocker 7 — forest/
        // landscape). `--validate` gates authored-vs-measured to 5°.
        sunAzimuthDeg: 216.3,
        sunElevationDeg: 41.2,
        note: 'Forest-slope HDRI: low-contrast green bounce light with a high canopy sun. Authored 216.3°/41.2° vs measured HDRI 216.34°/41.15° = -0.04° azimuth / 0.05° elevation, inside the 5° gate; the runtime applies one shared prefiltered studio IBL pair, not this scene\'s HDRI.'
    },
    assets: [
        {
            // Near hero conifer: the complete scanned woody subset (~110 k) + 10 cards.
            // The T42 request of 150–200 k cannot be met from this source: the woody
            // subset is 110.7 k triangles and the 4.07 M needle faces are cards, because
            // collapsing them at any budget removes the canopy (measured).
            polyhavenId: 'fir_tree_01',
            component: 'forest-fir-hero',
            role: 'hero',
            targetTriangles: 115_000,
            textureTier: 1024,
            alphaMode: 'MASK',
            canopy: { mode: 'cards', cards: 10, atlasEdge: 1024, maxCanopyTriangles: 60 },
            placements: [
                { x: -6, z: 4, yOffset: -0.1, rotationYDeg: 18, scale: 1, note: 'near hero fir, west of the trail' },
                { x: 9, z: -12, yOffset: -0.1, rotationYDeg: 142, scale: 0.95, note: 'near hero fir, upslope' }
            ]
        },
        {
            polyhavenId: 'pine_tree_01',
            component: 'forest-pine-hero',
            role: 'hero',
            targetTriangles: 115_000,
            textureTier: 1024,
            alphaMode: 'MASK',
            canopy: { mode: 'cards', cards: 10, atlasEdge: 1024, maxCanopyTriangles: 60 },
            placements: [
                { x: 16, z: 14, yOffset: -0.1, rotationYDeg: 76, scale: 1, note: 'near hero pine, east edge' },
                { x: -12, z: -20, yOffset: -0.1, rotationYDeg: 305, scale: 0.9, note: 'near hero pine, lower slope' }
            ]
        },
        {
            // Background conifers: ~1.8 k trunk + 4 cards + 512 atlas each.
            polyhavenId: 'fir_tree_01',
            component: 'forest-fir-card',
            role: 'vegetation',
            targetTriangles: 1_800,
            textureTier: 512,
            alphaMode: 'MASK',
            canopy: { mode: 'cards', cards: 4, atlasEdge: 512, maxCanopyTriangles: 24 },
            scatter: {
                count: 18,
                seed: 38101,
                area: { minX: -48, maxX: 7, minZ: -48, maxZ: 9 },
                scale: { min: 0.85, max: 1.25 },
                maxSlopeDeg: 40,
                minHeight: 6,
                maxHeight: 54,
                minSpacingMeters: 4.3,
                clear: { x: -14, z: 12, radiusMeters: 12 }
            }
        },
        {
            polyhavenId: 'pine_tree_01',
            component: 'forest-pine-card',
            role: 'vegetation',
            targetTriangles: 1_800,
            textureTier: 512,
            alphaMode: 'MASK',
            canopy: { mode: 'cards', cards: 4, atlasEdge: 512, maxCanopyTriangles: 24 },
            scatter: {
                count: 14,
                seed: 38111,
                area: { minX: -21, maxX: 49, minZ: -24, maxZ: 49 },
                scale: { min: 0.9, max: 1.3 },
                maxSlopeDeg: 42,
                minHeight: 0,
                maxHeight: 44,
                minSpacingMeters: 4.9,
                clear: { x: -14, z: 12, radiusMeters: 12 }
            }
        },
        {
            // Young sapling: card-based twig material in the source, 12 k keeps it readable.
            // T57c: texture tier 512 (was 1 K). The sapling is a scattered near-prop at
            // 5 m spacing; at 512 its bark maps stop duplicating the pine hero's 1 K bark
            // atlas uploads (2 of the forest's 4 cross-GLB duplicates, 8.4 MiB VRAM).
            polyhavenId: 'pine_sapling_small',
            component: 'forest-sapling',
            role: 'prop',
            targetTriangles: 12_000,
            textureTier: 512,
            alphaMode: 'MASK',
            // Three same-size variants sit at the origin; take one, do not stack them.
            variantMode: 'largest',
            scatter: {
                count: 10,
                seed: 38121,
                area: { minX: -37, maxX: 37, minZ: -37, maxZ: 37 },
                scale: { min: 0.9, max: 1.4 },
                maxSlopeDeg: 34,
                minHeight: 0,
                maxHeight: 40,
                minSpacingMeters: 5,
                clear: { x: -14, z: 12, radiusMeters: 12 }
            }
        },
        {
            // Mossy outcrop: one rock from the set (variantPattern), not all six stacked.
            polyhavenId: 'rock_moss_set_01',
            component: 'forest-moss-rock',
            role: 'prop',
            targetTriangles: 15_000,
            textureTier: 1024,
            variantPattern: 'rock05',
            placements: [
                { x: 4, z: -6, yOffset: -0.35, rotationYDeg: 22, scale: 1.1, note: 'mossy outcrop by the trail' },
                { x: -17, z: 15, yOffset: -0.3, rotationYDeg: 143, scale: 0.85, note: 'second outcrop' }
            ]
        },
        {
            // Scatter rocks: heaviest single rock, then decimated hard.
            polyhavenId: 'rock_moss_set_02',
            component: 'forest-moss-rock-scatter',
            role: 'vegetation',
            targetTriangles: 700,
            textureTier: 512,
            variantMode: 'largest',
            scatter: {
                count: 20,
                seed: 38131,
                area: { minX: -43, maxX: 43, minZ: -43, maxZ: 43 },
                scale: { min: 0.25, max: 0.6 },
                maxSlopeDeg: 30,
                minHeight: 0,
                maxHeight: 40,
                minSpacingMeters: 6,
                clear: { x: -14, z: 12, radiusMeters: 12 }
            }
        },
        {
            polyhavenId: 'tree_stump_01',
            component: 'forest-stump',
            role: 'prop',
            targetTriangles: 8_000,
            textureTier: 1024,
            placements: [
                { x: -2, z: -1, yOffset: -0.15, rotationYDeg: 310, scale: 1, note: 'stump on the slope shoulder' },
                { x: 15, z: 22, yOffset: -0.15, rotationYDeg: 74, scale: 0.85, note: 'second stump' }
            ]
        },
        {
            polyhavenId: 'dead_tree_trunk',
            component: 'forest-log',
            role: 'prop',
            targetTriangles: 10_000,
            textureTier: 1024,
            placements: [
                { x: -10, z: 6, yOffset: 0.1, rotationYDeg: 268, scale: 1.1, note: 'fallen log across the slope' },
                { x: 10, z: -17, yOffset: 0.1, rotationYDeg: 12, scale: 0.9, note: 'second log' }
            ]
        },
        {
            polyhavenId: 'pine_roots',
            component: 'forest-roots',
            role: 'prop',
            targetTriangles: 12_000,
            textureTier: 1024,
            variantPattern: 'roots_a',
            placements: [{ x: -21, z: -4, yOffset: 0.05, rotationYDeg: 195, scale: 1.2, note: 'exposed root plate' }]
        },
        {
            polyhavenId: 'fern_02',
            component: 'forest-fern',
            role: 'vegetation',
            targetTriangles: 1_200,
            textureTier: 512,
            alphaMode: 'MASK',
            variantPattern: 'fern_02_a',
            scatter: {
                count: 40,
                seed: 38141,
                area: { minX: -37, maxX: 37, minZ: -37, maxZ: 37 },
                scale: { min: 0.9, max: 1.6 },
                maxSlopeDeg: 34,
                minHeight: 0,
                maxHeight: 40,
                minSpacingMeters: 4,
                clear: { x: -14, z: 12, radiusMeters: 12 }
            }
        },
        {
            polyhavenId: 'grass_medium_01',
            component: 'forest-grass',
            role: 'vegetation',
            targetTriangles: 320,
            textureTier: 512,
            alphaMode: 'MASK',
            variantPattern: 'tall_a',
            scatter: {
                count: 50,
                seed: 38151,
                area: { minX: -34, maxX: 34, minZ: -34, maxZ: 34 },
                scale: { min: 0.6, max: 1.2 },
                maxSlopeDeg: 28,
                minHeight: 0,
                maxHeight: 34,
                minSpacingMeters: 3.6,
                clear: { x: -14, z: 12, radiusMeters: 10 }
            }
        },
        {
            polyhavenId: 'shrub_01',
            component: 'forest-shrub',
            role: 'vegetation',
            targetTriangles: 420,
            textureTier: 512,
            alphaMode: 'MASK',
            scatter: {
                count: 25,
                seed: 38161,
                area: { minX: -34, maxX: 34, minZ: -34, maxZ: 34 },
                scale: { min: 0.8, max: 1.5 },
                maxSlopeDeg: 32,
                minHeight: 0,
                maxHeight: 30,
                minSpacingMeters: 4.4,
                clear: { x: -14, z: 12, radiusMeters: 10 }
            }
        }
    ],
    camera: {
        // Eye-level stands on the trail contour at (-14,12) looking WNW at (-40,26):
        // across the slope, so trunks sit in profile and the valley shows behind them.
        // The third hero fir that used to stand at (-18,20) — 8 m from this camera and
        // inside the frame corner — is gone, which removes the close card plane that
        // filled the T45 eye-level still.
        azimuthsDeg: [120, 240, 300],
        eyeHeightMeters: 1.7,
        eyeLevel: { position: [-14, 12], target: [-40, 26], pitchDeg: 4 },
        orbitCenter: [0, 0],
        // Orbits stay INSIDE the 110 m tile and above the 18.9–20.4 m canopies: the T52
        // first pass used 60–126 m distances, so the camera saw the tile as a floating
        // tabletop from outside; a 30° pitch then looked straight down at the floor.
        // 31/44/57 m at 24/18/12° is an oblique canopy view inside the stand.
        clearanceMeters: 26,
        distanceFactors: [0.28, 0.4, 0.52],
        pitchDeg: [24, 18, 12]
    },
    budget: {
        // Four hero conifers at ~111 k + terrain 133 k + 32 background card trees + understory.
        targetTriangles: 1_050_000,
        maxTriangles: 1_500_000,
        // Hero conifers + leaf-litter floor + card atlases. Measured after the rework;
        // the gate fails over this value (P0-3).
        maxVramBytes: 256 * 1024 * 1024,
        maxTextureEdge: 1024,
        // T57c: 4 → 3 duplicate uploads (22.37 → 12.00 MiB). The sapling's 512 tier
        // removed its 1K bark copies; 3 remain — the fir/pine hero scans ship the same
        // trunk_a diffuse + normal bytes in two GLBs (2 × 5.33 MiB), and the sapling's
        // 512 bark ARM equals the pine card tree's (1.33 MiB). Both heroes are close-up
        // and the ARM is roughness data, so the residue is declared and gated instead of
        // trading visible bark detail for VRAM.
        maxDuplicateImages: 3,
        maxDuplicateVramBytes: 13 * 1024 * 1024
    },
    notes: [
        'Canopy cards are baked from the source needle geometry: albedo+alpha render of the twig subset through an orthographic camera, applied to crossed quads with alphaMode MASK.',
        'Four hero conifers keep the full 110–113 k scanned woody subset plus cards (150–200 k of real needle geometry is not available: the source woody subset is smaller and collapse deletes the needles).',
        'Water, wind and understory animation remain runtime work; the GLBs are static.',
        'T57c: the rock band is slope-assigned (grey marble_cliff_01 on faces steeper than 26°), so there is no 40 m elevation seam; the runtime sun is within the 5° gate (azimuth/elevation errors are recorded per scene).'
    ]
};
