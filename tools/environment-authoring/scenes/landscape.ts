/**
 * Landscape scene recipe — Dolomites alpine basin below Tre Cime di Lavaredo.
 *
 * T45/T52 rework of the T38 landscape:
 *   - P0-5: the green `rocky_terrain_02` band is replaced with a massif-scale marble
 *     cliff scan (`marble_cliff_03`, 300 m tiles) above the 120 m contour; the
 *     basin/scree foot uses `aerial_grass_rock` at 40 m tiles with NO normal map (a 1K
 *     normal at 9 m tiling aliased into a 1 m grid). T57c: the 120 m boundary is an
 *     upward-only 6 m fringe plus a 6 m coherent dither; the old 24 m signed jitter
 *     produced a hard 1 m stair contour (T56 blocker 3) and is gone.
 *   - P0-5 composition: the 480 m DEM carries a real 470 m massif on its SOUTH half;
 *     the eye-level camera looks south up that wall (T45 looked north into the valley
 *     haze) and the props sit at the basin foot at z = 30–120, with trees scaled to
 *     11–12 m instead of 4–5 m so they read at 50 m.
 *   - P0-3: no 2 K in this scene (the nearest hero is 50+ m away); grass/shrub
 *     scatter is 512.
 *   - P0-1: canonical manifests; scene root pinned to the datum so y = 0 is the basin
 *     floor (2313.4 m above sea level on this tile).
 */

import type { SceneRecipe } from '../lib/scene';

export const landscapeScene: SceneRecipe = {
    id: 'landscape-trecime',
    title: 'Landscape — Dolomites alpine basin',
    anchor: {
        place: 'Approach to Tre Cime di Lavaredo, Dolomites, Italy',
        lat: 46.6205,
        lon: 12.3055,
        rationale:
            'Limestone basin beneath a real ridge; the Poly Haven "Verdant Trail" rock faces and boulders are alpine limestone, so hero geometry and DEM relief describe the same geology.'
    },
    terrain: {
        heightmap: {
            lat: 46.6205,
            lon: 12.3055,
            sizeMeters: [480, 480],
            // 513 posts over 480 m = 0.94 m spacing, 524,288 triangles.
            resolution: 513,
            zoom: 15,
            // 2313.4 m is this tile's basin floor: scene y = 0 there.
            datumMeters: 2313.4,
            // Alpine karst relief at 0.4 m on a 0.94 m grid: the T38 1.6 m read as noise
            // on the ridge, and 0.5 m still made the massif shimmer.
            detail: { amplitudeMeters: 0.4, octaves: 5, seed: 3821 }
        },
        // 89°: the slope override is effectively off. At 55° it still cut scattered rock
        // islands through the massif face (T52 eye-level), so the band is elevation-led.
        // T57c: the boundary is no longer a 24 m signed jitter (that put 8,610 limestone
        // faces below 120 m and 13,238 grass faces above it — a 1 m stair contour).
        // Instead an upward-only 6 m fringe plus a 6 m coherent dither: limestone
        // never appears below 120 m, grass fringes above it, and the transition is a
        // blend that `seamGate` measures.
        steepRockAboveDeg: 89,
        bandFringeMeters: 6,
        bandBlendMeters: 6,
        // Constant slope: the boundary line's shape comes from the fringe/dither, not
        // from a shoreline cut. Kept at 0 so the recipe does not imply the old jitter.
        bandJitterMeters: 0,
        bandGates: [
            {
                // T57c shore-equivalent for the massif: limestone may not cross below its
                // nominal 120 m bound (the classification uses the quad's lowest corner, so
                // a triangle centroid can never fall below it). The 0.5 m slack is numeric
                // only; seamGate.maxUpperShareBelowBoundary additionally requires zero.
                material: 'landscape-limestone',
                minFaceHeightMeters: 119.5
            },
            {
                // Grass may only fringe above 120 m within the fringed blend zone:
                // 120 + 6 fringe + 6 dither + 1.5 centroid slack.
                material: 'landscape-grass-rock',
                maxFaceHeightMeters: 133.5
            }
        ],
        seamGate: {
            materials: ['landscape-grass-rock', 'landscape-limestone'],
            boundaryMeters: 120,
            transitionMeters: 36,
            // T57c: measure the BLEND, not a tidy contact. A hard contour is crossed
            // once per XZ transect; the upward fringe + coherent dither makes a transect
            // cross grass/limestone repeatedly. The boundary midpoint must also vary in
            // height (p10..p90), not sit on one contour.
            minChangesPerTransect: 1.6,
            // No limestone may cross below 120 m at all; the grass that fringes above it
            // is bounded to 10 % of the grass band (measured ~5.5 %).
            maxUpperShareBelowBoundary: 0,
            maxFloorShareAboveBoundary: 0.1,
            minBoundaryHeightSpanMeters: 5
        },
        skirtMeters: 10,
        macroVariationMeters: 120,
        materials: [
            {
                polyhavenId: 'aerial_grass_rock',
                material: 'landscape-grass-rock',
                // No normal map on the 500 m massif: a 1K tangent-space normal at 9 m
                // tiling aliased into a visible 1 m grid (the T52 mid view). Diffuse +
                // ARM roughness is stable at distance; macro COLOR_0 adds variation.
                maps: ['Diffuse', 'arm'],
                resolution: '1k',
                // 40 m tiles: 1K over 40 m is 26 px/m at the 50–150 m foreground, and the
                // tiling repeat is far larger than the 9 m grid that shimmered.
                tilingMeters: 40,
                elevationBand: [-5, 120]
            },
            {
                // Marble Cliff 03: a drone scan whose natural extent is ~5.7 km, i.e. the
                // only Poly Haven rock texture authored at MASSIF scale. 2 m wall scans
                // (rock_wall_02) and quarry floors (marble_cliff_01) tile into obvious
                // fish scales or cracks on a 350 m face (both tried in T52).
                polyhavenId: 'marble_cliff_03',
                material: 'landscape-limestone',
                maps: ['Diffuse', 'arm'],
                resolution: '1k',
                // 300 m tiles: ~3.5 px/m over the upper wall, no visible repeat, and the
                // strata are 50-100 m features — the correct scale for a massif.
                tilingMeters: 300,
                // T69 projection is charted planar: the 44-48° face uses a steep-sector
                // chart with one fixed slope basis, so texture does not smear and no
                // triangle mixes projections (T68 276x UV seam).
                elevationBand: [120, 600]
            }
        ]
    },
    ibl: {
        // Pure-sky edit of the same Kloofendal capture: identical sun/photometry, but a
        // sky-only background. The non-pure version put its grassy hilltop horizon into
        // every still (the T52 first pass read as a hazy plain behind the massif).
        hdriId: 'kloofendal_43d_clear_puresky',
        resolution: '4k',
        // Aligned to the measured HDRI sun (216.16° / 42.92°). The old 150° / 41°
        // authored direction was 66° off the HDRI and the evidence render added a sun
        // lamp next to that HDRI, so the massif was lit from two directions (T56
        // blocker 7). `--validate` gates authored-vs-measured to 5°.
        sunAzimuthDeg: 216.2,
        sunElevationDeg: 42.9,
        note: 'Clear-sky HDRI (pure sky): hard sun plus blue sky dome. Authored 216.2°/42.9° vs measured HDRI 216.16°/42.92° = 0.04° azimuth / -0.02° elevation, inside the 5° gate; the runtime applies one shared prefiltered studio IBL pair, not this scene\'s HDRI.'
    },
    assets: [
        {
            polyhavenId: 'rock_face_01',
            component: 'landscape-rock-face-a',
            role: 'prop',
            targetTriangles: 20_000,
            // 80+ m away: 512 keeps the scene VRAM flat instead of 8 MB per map.
            textureTier: 512,
            placements: [{ x: -100, z: 44, yOffset: -2, rotationYDeg: 214, scale: 1.6, note: 'west basin buttress' }]
        },
        {
            polyhavenId: 'rock_face_02',
            component: 'landscape-rock-face-b',
            role: 'prop',
            targetTriangles: 29_000,
            textureTier: 512,
            placements: [{ x: 98, z: 48, yOffset: -2, rotationYDeg: 122, scale: 1.9, note: 'east buttress' }]
        },
        {
            polyhavenId: 'boulder_01',
            component: 'landscape-boulder',
            role: 'hero',
            targetTriangles: 24_000,
            // Measured collapse floor: 66,122 scanned faces stall at ~26.6 k.
            maxTriangles: 28_000,
            textureTier: 1024,
            placements: [
                { x: -24, z: 106, yOffset: -0.5, rotationYDeg: 65, scale: 1.5, note: 'glacial erratic on the basin floor' },
                { x: 34, z: 118, yOffset: -0.5, rotationYDeg: 201, scale: 1.3, note: 'second erratic' }
            ]
        },
        {
            polyhavenId: 'boulder_01',
            component: 'landscape-scree-boulder',
            role: 'vegetation',
            targetTriangles: 700,
            // Same scan as the hero boulder, so it inherits the ~26.6 k collapse floor;
            // the instance count is small for that reason.
            maxTriangles: 28_000,
            textureTier: 512,
            variantMode: 'largest',
            scatter: {
                // 26,613 triangles is the measured collapse floor of this scan, so the
                // instance count IS the budget here: 8 erratics ≈ 213 k placed triangles.
                count: 8,
                seed: 38201,
                area: { minX: -120, maxX: 120, minZ: 50, maxZ: 130 },
                scale: { min: 0.6, max: 1.2 },
                maxSlopeDeg: 34,
                minHeight: 3,
                maxHeight: 90,
                minSpacingMeters: 18
            }
        },
        {
            // tree_small_02: a sparse spring scan, fine at 60 m on the basin flanks.
            // Keeping a second species here also keeps the two tree GLBs from embedding
            // the same nine island_tree images (nine duplicate uploads, T52).
            polyhavenId: 'tree_small_02',
            component: 'landscape-tree-a',
            role: 'hero',
            targetTriangles: 18_000,
            // Measured leaf-geometry floor: 2.06 M faces stall at ~42.9 k.
            maxTriangles: 46_000,
            textureTier: 1024,
            alphaMode: 'MASK',
            placements: [
                { x: -56, z: 96, yOffset: -0.2, rotationYDeg: 30, scale: 2.4, note: 'solitary larch, west basin' },
                { x: 46, z: 84, yOffset: -0.2, rotationYDeg: 205, scale: 2.2, note: 'solitary larch, east basin' }
            ]
        },
        {
            // island_tree_02: a full-crown tree at the eye-level frame centre; the sparse
            // tree_small_02 read as a dead sapling there (T52 landscape).
            polyhavenId: 'island_tree_02',
            component: 'landscape-tree-b',
            role: 'hero',
            targetTriangles: 16_000,
            textureTier: 1024,
            alphaMode: 'MASK',
            placements: [{ x: 2, z: 106, yOffset: -0.2, rotationYDeg: 88, scale: 2.6, note: 'tree at the basin mouth' }]
        },
        {
            polyhavenId: 'grass_medium_01',
            component: 'landscape-grass',
            role: 'vegetation',
            targetTriangles: 500,
            textureTier: 512,
            alphaMode: 'MASK',
            variantPattern: 'tall_a',
            scatter: {
                count: 80,
                seed: 38211,
                area: { minX: -80, maxX: 90, minZ: 40, maxZ: 140 },
                scale: { min: 0.9, max: 1.8 },
                maxSlopeDeg: 26,
                minHeight: 0,
                maxHeight: 120,
                minSpacingMeters: 7,
                clear: { x: 0, z: 140, radiusMeters: 6 }
            }
        },
        {
            polyhavenId: 'shrub_01',
            component: 'landscape-shrub',
            role: 'vegetation',
            targetTriangles: 400,
            textureTier: 512,
            alphaMode: 'MASK',
            scatter: {
                count: 50,
                seed: 38221,
                area: { minX: -90, maxX: 100, minZ: 30, maxZ: 140 },
                scale: { min: 1.0, max: 2.0 },
                maxSlopeDeg: 30,
                minHeight: 0,
                maxHeight: 110,
                minSpacingMeters: 6.5
            }
        }
    ],
    camera: {
        // Eye-level stands on the basin at (0,140), h≈75 m, and looks SOUTH up the
        // 470 m massif: meadow and the rock outcrop in the foreground, the larches and
        // erratics at 20–60 m, then the grass/scree wall and its limestone top. The T45
        // camera looked north into the valley haze and never showed the massif.
        azimuthsDeg: [90, 60, 125],
        eyeHeightMeters: 1.7,
        eyeLevel: { position: [0, 140], target: [0, -40], pitchDeg: 16 },
        // Orbit centre is the basin foot, not the tile centre; cameras sit north of it
        // looking south so the massif is always the backdrop.
        orbitCenter: [0, 60],
        clearanceMeters: 30,
        distanceFactors: [0.28, 0.45, 0.65],
        pitchDeg: [10, 15, 20]
    },
    budget: {
        targetTriangles: 1_100_000,
        maxTriangles: 1_500_000,
        // No 2 K set in this scene: the nearest hero is 40+ m from the camera.
        maxVramBytes: 256 * 1024 * 1024,
        maxTextureEdge: 1024,
        // The two terrain sets + seven prop scans embed distinct image payloads; any
        // cross-GLB duplicate is a regression here (T57c gate).
        maxDuplicateImages: 0,
        maxDuplicateVramBytes: 0
    },
    notes: [
        'The 480 m extent is kept because the DEM massif (470 m of relief on the south half) only reads as a mountain at this scale; the props that matter sit within 120 m of the eye camera and are scaled for that distance.',
        'The broken one-sided `mountainside` scan is no longer shipped: from the basin it presents its hollow back as a dark hole (T52 eye-level). The outcrop is represented by the rock faces and boulders.',
        'Snow, waterfalls and atmospheric effects are runtime/shader work and out of scope.',
        'T57c: the grass/limestone boundary is an upward-only 6 m fringe with a 6 m coherent dither (no limestone below 120 m, grass fringes above it inside the 12 m blend), the terrain uses charted planar UVs with per-chart vertex splits (T69), and the runtime sun is within the 5° gate (full azimuth/elevation errors are recorded).'
    ]
};
