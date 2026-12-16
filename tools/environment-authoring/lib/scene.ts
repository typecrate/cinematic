/**
 * Scene recipe model for the environment authoring pipeline (T38 → T45 rework).
 *
 * A scene is data: geographic anchor, terrain heightmap request, CC0 asset tiers
 * with explicit triangle budgets and texture tiers, plus placement/scatter rules.
 * The build turns one recipe into
 *   - canonical `cinematic.asset/v1` manifests + the GLBs they describe,
 *   - one canonical `cinematic.assembly/v1` per scene (one component per instance),
 *   - an `environment-evidence/v1` sidecar with placements/budgets/provenance.
 *
 * Frame: metres, Y-up, right-handed (glTF). Placements are authored in the scene
 * frame: origin at the anchor's heightmap centre, +X east, +Z north, +Y up.
 * `terrain.heightmap.datumMeters` is the absolute elevation that becomes y = 0.
 */

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

/**
 * Texture tier policy (P0-3). 2K is reserved for the one hero a player can stand
 * next to; everything else is 1K, and scatter LODs (≤ 2 k triangles) are 512.
 * Tiers are applied by downscaling the imported image inside Blender, which is
 * verified by the inspector (embedded image dimensions in the shipped GLB).
 */
export type TextureTier = 512 | 1024 | 2048;

export type Placement = {
    /** Scene-frame X/Z in metres; Y is resolved from the terrain unless `absoluteY` is set. */
    x: number;
    z: number;
    /**
     * Vertical offset above the terrain surface (metres). Negative sinks the asset.
     * Optional and ignored when `absoluteY` pins the height (waterline props).
     */
    yOffset?: number;
    /** Absolute Y in metres; overrides terrain resolution (used for water-level props). */
    absoluteY?: number;
    /** Yaw around +Y, degrees, clockwise seen from above. */
    rotationYDeg: number;
    /** Uniform scale multiplier applied on top of the asset's metre normalization. */
    scale: number;
    /** Free-form note recorded in the evidence document. */
    note?: string;
};

export type ScatterRule = {
    /** Number of instances. */
    count: number;
    /** PRNG seed; changing it changes the layout deterministically. */
    seed: number;
    /** XZ rectangle in scene metres (centre-relative). */
    area: { minX: number; maxX: number; minZ: number; maxZ: number };
    /** Uniform scale range. */
    scale: { min: number; max: number };
    /** Terrain slope filter in degrees measured from horizontal (0 = flat). */
    maxSlopeDeg: number;
    /** Height filter in metres above the scene origin. */
    minHeight: number;
    maxHeight: number;
    /** Reject placements closer than this to the previous accepted point. */
    minSpacingMeters: number;
    /**
     * Camera-clear disc in scene XZ. A full-height canopy card seen edge-on is a thin
     * dark strip, and one standing 3 m from the eye-level camera ruins the evidence
     * still (T52 forest eye-level): the eye-level camera is kept clear of scatter.
     */
    clear?: { x: number; z: number; radiusMeters: number };
};

/** Canopy impostor spec: crossed alpha-MASK cards baked from the source needles. */
export type CanopySpec = {
    mode: 'cards';
    /** Crossed card count (4 = two perpendicular pairs, 8 = four pairs). */
    cards: number;
    /** Baked atlas edge in pixels; drives canopy detail and VRAM. */
    atlasEdge: 512 | 1024;
    /** Canopy tri share ceiling, reported as `canopyTriangles` in the evidence. */
    maxCanopyTriangles: number;
};

export type AssetTier = {
    /** Poly Haven asset id (CC0). */
    polyhavenId: string;
    /** Stable local component id used in file names and the manifest ids. */
    component: string;
    /** Pipeline role: drives texture tier defaults and evidence grouping. */
    role: 'hero' | 'prop' | 'vegetation';
    /** TRIANGLE budget for the decimated GLB (not the source polycount). */
    targetTriangles: number;
    /** Acceptance ceiling when the decimator provably cannot reach the budget. */
    maxTriangles?: number;
    /** Explicit texture tier; defaults follow the role policy in `textureTierFor`. */
    textureTier?: TextureTier;
    /** Explicit metre scale override; omit to trust the glTF's own metre bounds. */
    scaleToMetres?: number;
    /** Alpha mode the exported material must carry. Foliage must be MASK. */
    alphaMode?: 'OPAQUE' | 'MASK';
    /**
     * How to pick one representation when the source ships several meshes:
     * `auto` = LOD-aware + first content variant, `largest` = the single heaviest
     * object (content variants like `rock_moss_set_02_rock03`), `pattern` = a
     * substring match.
     */
    variantMode?: 'auto' | 'largest';
    /** Substring selecting one mesh object when `variantMode` is not enough. */
    variantPattern?: string;
    /** Baked-canopy path for conifers (P0-2). */
    canopy?: CanopySpec;
    /** Explicit placements (hero/prop) or a scatter rule (instanced content). */
    placements?: Placement[];
    scatter?: ScatterRule;
};

export type TerrainMaterial = {
    /** Poly Haven texture-set id. */
    polyhavenId: string;
    /** Stable material name in the terrain GLB. */
    material: string;
    /** Maps to download (Poly Haven keys: Diffuse, nor_gl, arm). */
    maps: string[];
    resolution: '1k' | '2k' | '4k';
    /** UV repeat distance in metres — one texture tile covers this many metres. */
    tilingMeters: number;
    /**
     * Elevation range of this band. Used by `elevation`-assigned bands as the
     * classification range; for a `slope` band it is the report range only.
     */
    elevationBand: [number, number];
    /**
     * How faces are assigned this material (T57c):
     *   `elevation` (default) — the face's fringe-offset mean height selects the band;
     *   `slope` — the band is used ONLY for faces steeper than `steepRockAboveDeg` and
     *   is excluded from the elevation chain. The forest rock band is slope-assigned:
     *   its old 40 m elevation boundary read as a straight diagonal seam across the
     *   uniform forest slope (T56 blocker 4).
     */
    assignment?: 'elevation' | 'slope';
};

/**
 * Post-build geometry gate for one terrain material (T57c). Evaluated by
 * `lib/terrain.ts` from the shipped GLB bytes in `--mesh-terrain` and again in
 * `--validate`, so a build report cannot talk a bad mesh into passing.
 */
export type TerrainFaceGate = {
    /** Material the gate applies to; `<material>-skirt` objects are excluded. */
    material: string;
    /** No triangle centroid below this height (metres, scene frame). */
    minFaceHeightMeters?: number;
    /** No triangle centroid above this height (metres, scene frame). */
    maxFaceHeightMeters?: number;
    /** Triangles must sit at/above this slope (degrees from horizontal). */
    minFaceSlopeDeg?: number;
    /** Share of triangles allowed to violate `minFaceSlopeDeg` (smooth-normal tolerance). */
    maxSlopeViolationShare?: number;
    /**
     * Flat triangles below a height: the wall-projection "zebra" artefact T56 found on
     * the shore beach (24,876 flat rock faces below 2 m at the time).
     */
    maxFlatFacesBelow?: { heightMeters: number; slopeDeg: number; maxCount: number };
};

/**
 * Seam gate between two terrain materials (T57c). A hard elevation contour is a single
 * line: the upper band sits above the boundary, the floor band below it, and an XZ
 * transect crosses it once. A blended boundary permits a bounded floor-band fringe above
 * the boundary and interleaves the two materials; the upper band still never crosses
 * below the boundary. Measured here on 4 m XZ columns.
 */
export type TerrainSeamGate = {
    /** The floor and upper material whose boundary is gated. */
    materials: [string, string];
    /** Nominal boundary height authored by the recipe (metres). */
    boundaryMeters: number;
    /** Half-width of the measured transition zone around the boundary (metres). */
    transitionMeters: number;
    /**
     * Mean dominant-material changes per 4 m XZ transect that crosses the boundary.
     * A hard contour is crossed once per transect (1.0); an interleaved blend is
     * crossed repeatedly (≥ 1.6).
     */
    minChangesPerTransect: number;
    /** No upper-band face may sit below the nominal boundary at all. */
    maxUpperShareBelowBoundary: number;
    /** Ceiling on the share of floor-band faces above the nominal boundary (the blend). */
    maxFloorShareAboveBoundary: number;
    /** p10..p90 span of the per-column boundary midpoint heights (not a straight line). */
    minBoundaryHeightSpanMeters: number;
};

export type TerrainRecipe = {
    /** Heightmap source description (DEM anchor + procedural detail disclosure). */
    heightmap: {
        lat: number;
        lon: number;
        sizeMeters: Vec2;
        resolution: number;
        zoom: number;
        /** Absolute elevation that becomes scene y = 0 (see module header). */
        datumMeters: number;
        detail: { amplitudeMeters: number; octaves: number; seed: number };
    };
    /** Material bands applied to the terrain in elevation order. */
    materials: TerrainMaterial[];
    /**
     * Sea/water surface in scene metres (post-datum). Faces below `waterLevel` are
     * water domain and are NOT emitted; `waterSurface` is where the runtime puts
     * the water plane.
     */
    waterLevel?: number;
    waterSurface?: number;
    /**
     * Authored shoreline for flat coasts: faces on the negative side of `normal`
     * (pointing landward) are culled. A 5 m DEM cannot separate a beach that sits
     * at the waterline from the sea surface.
     */
    waterPlane?: {
        point: Vec3;
        normal: Vec3;
        /** Depth of the cut edge below the water surface (metres); hides the skirt. */
        dropMeters?: number;
        /** Distance over which the dropped edge blends back into the natural beach. */
        dropRangeMeters?: number;
        /** Dry height reached at the inland end of the blend (stops tidal pooling). */
        liftMeters?: number;
        note: string;
    };
    /** Faces steeper than this take the slope-assigned (rock) band, or the last band
     *  when no band is slope-assigned (shore/landscape override). */
    steepRockAboveDeg?: number;
    /**
     * The slope override only applies at/above this height. T57c: the shore override
     * used to paint the 0.3 m beach micro-relief rock (35,078 rock faces below the
     * sand band, 24,876 of them flat) because a 18° threshold is inside the beach's
     * own slope noise; below the sand-band top the beach now stays sand.
     */
    slopeOverrideMinHeightMeters?: number;
    /** Skirt depth (metres) added around the terrain border so no open edge shows. */
    skirtMeters?: number;
    /** Macro tint variation wavelength (metres); 0 disables the COLOR_0 channel. */
    macroVariationMeters?: number;
    /**
     * Shoreline curvature for the authored water cut (metres). T57c: this is NOT the
     * material-band boundary any more — the signed band jitter put rock faces below
     * the sand band (T56 blocker 2). Use `bandFringeMeters` for band boundaries.
     */
    bandJitterMeters?: number;
    /**
     * Upward-only material-boundary fringe (metres), multi-octave noise in [0, fringe].
     * Upper bands never appear below their nominal lower bound; the floor band fringes
     * above it. This is what makes a boundary irregular without mixing rock down onto
     * the beach or limestone down the basin.
     */
    bandFringeMeters?: number;
    /**
     * Coherent dither width above the (fringed) boundary (metres). A low-frequency
     * noise threshold is compared with a probability rising 0→1 over this width, so the
     * boundary becomes interleaved patches instead of a 1 m stair contour (T56 blocker
     * 3). Only ever adds upper material above the boundary. A per-quad coin flip was
     * tried first and collapsed the blend into a ~5 m shell.
     */
    bandBlendMeters?: number;
    /** Geometry gates evaluated from the shipped terrain GLB (T57c). */
    bandGates?: TerrainFaceGate[];
    /** Blended-seam gate between two terrain materials (T57c). */
    seamGate?: TerrainSeamGate;
};

export type IblRecipe = {
    /** Poly Haven HDRI id (CC0) used for evidence renders and SH lighting. */
    hdriId: string;
    resolution: '2k' | '4k';
    /** Authored sun direction; compared with the HDRI's measured sun. */
    sunAzimuthDeg: number;
    sunElevationDeg: number;
    note: string;
};

/**
 * Evidence-render framing. The camera is solved in TS against the heightmap so the
 * eye is always above the terrain. Only the first still is eye level; near/mid/far
 * are orbit views (T57c render-claim accuracy: 3 of 12 stills are eye level, the
 * other 9 stand 26–196 m above the local ground).
 */
export type SceneCamera = {
    /** Azimuths in degrees (0 = +X east, 90 = +Z north) per orbit view. */
    azimuthsDeg: number[];
    /** The ground-relative eye height for the eye-level render (metres). */
    eyeHeightMeters: number;
    /** Orbit distances as a fraction of the scene's largest bounds axis. */
    distanceFactors: number[];
    /** Depression angles for the orbit views (degrees); positive = look down. */
    pitchDeg: number[];
    /**
     * Eye-level solve: stand at `position` (scene X/Z), look at `target` (scene X/Z).
     * The eye is `eyeHeightMeters` above the terrain and the target is the same height
     * plus `pitchDeg` (negative = looking down). Without this the eye-level view aims at
     * the centroid of the unique placements and, on a slope, points into the hillside
     * (the first T45 forest eye-level render was a leaf-litter close-up).
     */
    eyeLevel?: { position: Vec2; target: Vec2; pitchDeg?: number };
    /** Orbit centre (scene X/Z); defaults to the centroid of unique placements. */
    orbitCenter?: Vec2;
    /** Minimum clearance above the highest terrain under an orbit camera (metres). */
    clearanceMeters?: number;
};

export type SceneRecipe = {
    id: string;
    title: string;
    anchor: {
        place: string;
        lat: number;
        lon: number;
        /** Why this location: what real feature the scene reproduces. */
        rationale: string;
    };
    terrain: TerrainRecipe;
    ibl: IblRecipe;
    assets: AssetTier[];
    camera: SceneCamera;
    budget: {
        /** Whole-scene triangle target including instances and the terrain component. */
        targetTriangles: number;
        /** Hard ceiling enforced by `--validate`. */
        maxTriangles: number;
        /** Texture VRAM ceiling for the shipped GLBs (P0-3 gate). */
        maxVramBytes: number;
        /** Largest accepted texture edge for any embedded image. */
        maxTextureEdge: TextureTier;
        /**
         * Cross-GLB duplicate-image ceiling (T57c). Every GLB embeds its own images and
         * the runtime loads one URI per component, so identical bytes in two files are
         * two uploads. 0 = no cross-GLB duplicate allowed; a scene whose source scans
         * share a bark atlas states the measured residue (forest: 2) instead of only
         * counting it (T56 blocker 9).
         */
        maxDuplicateImages: number;
        /** VRAM ceiling for those duplicate uploads (bytes). */
        maxDuplicateVramBytes: number;
    };
    notes: string[];
};

/** Texture tier policy, applied when a tier does not state one explicitly. */
export function textureTierFor(tier: AssetTier): TextureTier {
    if (tier.textureTier !== undefined) return tier.textureTier;
    // Scatter LODs: two maps at 512 are enough at 0.3–1.5 m on screen.
    if (tier.targetTriangles <= 2_000) return 512;
    if (tier.role === 'hero') return 2048;
    return 1024;
}

// --- Heightmap sampling (used by scatter and placement resolution) ------------

export type TerrainSampler = {
    heightAt: (x: number, z: number) => number;
    slopeDegAt: (x: number, z: number) => number;
    min: number;
    max: number;
};

/**
 * Bilinear sampler over the generated heightmap grid. Row 0 is +Z (north) and
 * column 0 is -X (west); out-of-extent samples clamp to the edge, which is only
 * reachable if a recipe places an asset outside its terrain.
 */
export function createSampler(params: { heights: Float32Array; resolution: number; sizeMeters: Vec2; metresPerPost: Vec2 }): TerrainSampler {
    const { heights, resolution, sizeMeters, metresPerPost } = params;
    const at = (column: number, row: number): number => heights[Math.min(resolution - 1, Math.max(0, row)) * resolution + Math.min(resolution - 1, Math.max(0, column))];
    const toGrid = (x: number, z: number): { column: number; row: number } => ({
        column: (x + sizeMeters[0] / 2) / metresPerPost[0],
        row: (sizeMeters[1] / 2 - z) / metresPerPost[1]
    });
    const heightAt = (x: number, z: number): number => {
        const { column, row } = toGrid(x, z);
        const c0 = Math.floor(column);
        const r0 = Math.floor(row);
        const fc = column - c0;
        const fr = row - r0;
        const top = at(c0, r0) * (1 - fc) + at(c0 + 1, r0) * fc;
        const bottom = at(c0, r0 + 1) * (1 - fc) + at(c0 + 1, r0 + 1) * fc;
        return top * (1 - fr) + bottom * fr;
    };
    const slopeDegAt = (x: number, z: number): number => {
        const step = Math.max(metresPerPost[0], metresPerPost[1]);
        const dx = (heightAt(x + step, z) - heightAt(x - step, z)) / (2 * step);
        const dz = (heightAt(x, z + step) - heightAt(x, z - step)) / (2 * step);
        return (Math.atan(Math.hypot(dx, dz)) * 180) / Math.PI;
    };
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const value of heights) {
        min = Math.min(min, value);
        max = Math.max(max, value);
    }
    return { heightAt, slopeDegAt, min, max };
}
