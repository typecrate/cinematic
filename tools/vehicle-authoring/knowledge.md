# packages/typecrate/cinematic/tools/vehicle-authoring — modular vehicle authoring pipeline

Reproducible authoring of the car and tank components from public, login-free sources. Everything
here writes into `Temp/t43/` (git-ignored scratch); nothing is promoted to `public/`, the asset
catalog, or the runtime by this tooling. `Temp/t36/` is read-only input (previous builds, the
portable Blender install).

The hand-off artefact is a pair of **real cinematic-core schemas**, both validated with core’s own
Rust parser (`Temp/t43/schema-check`):

- `cinematic.asset/v1` — one manifest per component GLB (`*.asset.json`, next to its GLB);
- `cinematic.assembly/v1` — the vehicle descriptors (`out/assemblies/*.assembly.json`).

There is no local descriptor format any more. `src/manifests.ts` only *builds* documents of those
shapes; `src/assembly.ts` / `src/vehicle-specs.ts` were deleted in T43 because a second, unvalidated
schema is how the T36 descriptors drifted from the runtime contract.

## What ships

| Asset | Component files | Reuse | Clips (by index) |
|---|---|---|---|
| E30-style 1980s coupe (de-badged) | `car-body.glb`, `car-wheel.glb` | 4 × wheel | `0 spin`, `1 spin-reverse`, `2 drive-steer`, `3 drive-steer-reverse`, `4 steer` |
| T-34/85-inspired blockout-plus | `tank-hull/turret/road-wheel/sprocket/idler/track.glb` | 10 × road wheel, 2 × sprocket, 2 × idler, 2 × track | running gear `0 spin`, `1 spin-reverse`; combined turret+gun `0 yaw`, `1 pitch` |

Components are real runtime references: one wheel GLB is instantiated four times by transform, one
road-wheel GLB ten times. Nothing is pre-merged or duplicated.

**The turret+gun is one asset (T51).** `tank-turret.glb` contains the turret shell *and* the gun; the
gun mesh is a child of the yaw node, so the yaw clip carries it. T47 blocked the previous design,
which placed the turret and gun as sibling leaves of a nested `vehicle.tank.turret-gun` assembly: an
assembly transform cannot be driven by another leaf’s clip, and a leaf can join exactly one animation
group, so yaw rotated the turret shell while the gun stayed put. The tank descriptor now places ONE
`turret` leaf; the gun asset manifest, the gun GLB and the nested assembly are gone.

Output licences: car **CC BY 4.0** (derivative of the CC BY 4.0 TinoD2 model), tank **CC0 1.0**.
Credits, change disclosure, trademark disclaimer and authored tank dimensions live in
`ATTRIBUTION.md` next to this file.

## Commands (run from the repo root)

```bash
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/00-fetch-sources.ts   # verify/download + lock (+ licence evidence)
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/01-source-inspect.ts  # .blend structure dumps
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/02-car-build.ts       # car components + textures
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/02b-car-clips.ts      # wheel clip contract rewrite
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/04-tank-build.ts      # tank components + textures + turret clip order
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/03-inspect.ts         # GLB validation + metrics (needs both builds)
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/05-assembly.ts        # core manifests + assemblies + render plans
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/06-render.ts          # evidence renders (Cycles/CPU)
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/07-verify.ts          # acceptance gate (incl. cinematic-core)
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/08-report.ts          # one folded summary
yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/build.ts --bundle             # T65 installable promotion bundle (Temp/t65/bundle)
```

`build.ts --bundle` never rebuilds a GLB: it hash-gates the eight T43 outputs against
`report/validation.json`, copies them, emits the hidden asset manifests with a public-root-relative
URI (`assets/vehicles/<component>.glb`), copies the two assembly roots, writes the corrected
`ATTRIBUTION.md` plus `provenance.json`, and writes `promotion-plan.json`. It performs the in-bundle
URI/reference/hash audit, but the authoritative parse/register/resolve pass is the Rust harness in
`Temp/t65/schema-check` (the T61 harness with `--uri-base`); run the command recorded in
`promotion-plan.json` → `verification.coreValidator` and archive the log under `Temp/t65/reports/`.

Order matters: `02b` needs `02`, `03` needs `02`/`02b`/**`04`** (a run that inspects before the tank
exists leaves stage 05 without tank inspections), `05` needs `03`, `06` needs `05`, and `07`/`08`
need `05`–`06`. `00` and `01` can run any time. `06` accepts `--hero`, `--clips`, `--only car|tank`.

`04-tank-build.ts` runs Blender and then **pins the combined turret asset’s clip order** (0 yaw,
1 pitch) with `composeClips`, recording `report/tank-clips.json`; Blender exports one animation per
animated object, so the index order is a rewrite, not an export guarantee.

`05-assembly.ts` clears stale manifests/render plans from `out/` before writing. That is not
cosmetic: a leftover `vehicle.tank.turret-gun.assembly.json` still referenced the removed gun asset and
made the core resolver fail (T51).

`07-verify.ts` shells out to `cargo run --offline --manifest-path Temp/t43/schema-check/Cargo.toml`.
The harness compiles `packages/typecrate/cinematic/crates/core` from source and registers/ resolves
every manifest with `parse_asset_json` / `parse_assembly_json` / `AssemblyLibrary`, so schema drift
is caught by the same code the runtime uses. `CARGO_TARGET_DIR` is redirected into `Temp/t43`.

## One-time bootstrap (not automated, deliberately)

Two external tools are not npm packages and must not be installed globally:

1. **Portable Blender 4.5.x** — `resolveBlender()` in `src/io.ts` tries, in order: `$VEHICLE_BLENDER`,
   `Temp/t43/blender/blender`, then the existing `Temp/t36/blender/blender` (read-only reuse). The
   pipeline runs it with `HOME`/`XDG_*`/`TMPDIR` redirected into the scratch root, so it never reads
   or writes the user’s Blender profile. URL and published sha256 are pinned in `sources.json`.
2. **rarlab unrar 7.30 portable** — unpack `rarlinux-x64-730.tar.gz` into `Temp/t36/unrar` (or set
   the path the car stage expects). Only needed to decode the E30 archive: it uses RAR5 compression
   method `v6`, which p7zip 26.02 reports as “Unsupported Method” for every texture. This is the
   single most likely reason a re-run of the car stage fails on a new machine.

`00-fetch-sources.ts` verifies every source **and every licence-evidence document** against pinned
size + sha256 and never re-requests something that already exists (except with `--force`).

Licence evidence pinned and archived under `Temp/t43/evidence/`:

- car: `sketchfab-e30.json` (API record: licence slug `by`, author TinoD2, description links the
  exact Drive archive), `sketchfab-page.html`, `sketchfab-author.html`, `cc-by-4.0-deed.html`,
  `cc-by-4.0-legalcode.txt`;
- tank: `opengameart-t34-85-page.html` (submission “t-34/85” — Author **Lotnik**, License(s) **CC0**,
  file `Rudy.blend`), `ambientcg-paint003-page.html`, `ambientcg-metalplates013-page.html` (both state
  CC0), `cc0-1.0-deed.html`, `cc0-1.0-legalcode.txt`.

`07-verify.ts` re-hashes all ten documents and additionally checks their content (the OGA page must
name Lotnik/CC0/Rudy.blend, the ambientCG pages must state CC0, the CC0 deed/legal code must be the
real documents), so “evidence exists” cannot pass with the wrong page.

## Design decisions worth knowing before changing anything

- **Axes.** Authored in Blender (Z up, front −Y), exported with the glTF `+Y up` conversion, so the
  shipped components are `+Y` up with front `+Z` and metre scale. In this convention `+X` is the
  vehicle’s **left**. Left-side wheel instances are yawed 180°, which is also why they read the
  authored `spin-reverse` clip: the schema has **no `direction` field**.
- **Clip index is contract.** The cinematic runtime addresses animation by clip index and a leaf can
  join exactly one animation group, so: car wheel clips are authored in the fixed order
  `spin, spin-reverse, drive-steer, drive-steer-reverse, steer` (`02b` rewrites the exporter’s three
  animations into that order, synthesising the combined clips by merging spin+steer channels, because
  Blender emits one animation per object); the combined turret+gun GLB is pinned to `yaw, pitch` by
  `04`. Every assembly group is `play: false` and is scrubbed from a runtime parameter; nothing
  autoplays.
- **One clip per leaf is the schema limit.** The turret+gun leaf selects clip 0 (yaw). Elevation is
  clip 1 in the same GLB and can be selected instead, but not at the same time; there is no second
  group that can reach it because the gun is not a second leaf. `05-assembly.ts` reports that as a
  limitation and `ATTRIBUTION.md` states it. Do not “fix” it by splitting the gun back out: that is
  the T47 blocker.
- **Animation-envelope bounds are vertex-accurate.** `src/inspect.ts` samples each clip at 33 times
  and transforms *vertices* to measure bounds and max-Y, instead of transforming mesh AABB corners.
  Rotating a corner-transformed AABB inflates it (a 0.623 m wheel at 45° reports 0.881 m), which
  previously pushed the car envelope 13 cm below ground and overstated the tank muzzle by 28 cm. The
  asset `bounds` in the manifests is that envelope.
- **Rest envelope vs swept envelope.** Because the gun is inside the turret asset, the turret’s
  declared animation envelope is the ~11 m disc the barrel sweeps, and core derives the tank
  assembly’s bounds from it. That is the truthful culling box; the *physical* size is the rest
  envelope, which `05-assembly.ts` composes from the REST bounds and writes to
  `report/manifest-report.json`. `07-verify.ts` gates both (`bounds.rest.tank` 3.04 × 2.74 × 9.02 m,
  `bounds.metres.tank (swept)` 11.02 × 3.65 × 11.02 m).
- **Sweep is measured from the keys.** The old 33-sample sweep summed quaternion deltas and lost a
  step where the full traverse crossed the ±180° hemisphere, reporting 337.7° for a real full turn.
  T51 measures the unwrap about the clip’s dominant axis, at both the sample times
  (`sweptDegrees`) and the file’s own keys (`sweptKeyDegrees`); both report exactly 360.00° for the
  turret. `07-verify.ts` gates `sweptKeyDegrees`.
- **The turret carries the gun — measured, not claimed.** `src/inspect.ts` computes, for the first
  rotation channel’s target node, the mesh nodes in its subtree and the union centroid of their
  vertices. A rigidly carried subtree orbits: the turret reports `carriedMeshNames =
  ["tank-gun-barrel","tank-turret-body"]`, `carriedOrbitDegrees = −360`, and two distinct radii —
  `carriedOrbitRadius = 0.55 m` is the farthest carried **mesh node origin** (the gun/trunnion node
  at `[0, 0.40, 0.55]`), while `carriedOrbitRadiusMin = carriedOrbitRadiusMax = 0.51 m` is the
  carried **vertex centroid** orbit. `07-verify.ts` gates both. A sibling gun cannot produce these
  numbers.
- **Gun pitch sign is negative-X = elevation.** The barrel points +Z; `R_x(+θ)` presses a +Z barrel
  down, so the elevation key is −20° about +X and the depression key is +6°. The descriptor,
  `ATTRIBUTION.md` and the verifier say exactly that, and `07-verify.ts` gates
  `rotationXAtSubtreePeak = −20°` plus a 1.50 m subtree rise. T47 found the old descriptor claimed
  the opposite.
- **One pivot per component.** The wheel’s origin *is* its axle centre (bounds min.y = −0.3116), the
  turret’s origin *is* its ring centre, the gun’s local origin *is* the trunnion (it is a node inside
  the turret GLB at `[0, 0.40, 0.55]`). Ground contact is an instance translation, never a baked
  offset.
- **Roots stay unanimated.** Every animated node is a child of a component root (`car-wheel` →
  `car-wheel-steer` → `car-wheel-spin`; `tank-turret` → `tank-turret-body` → `tank-gun-barrel`). The
  runtime owns root transforms; `03-inspect.ts` checks the node sets and clip targets.
- **Clips are absolute local rotations**, authored starting at identity so the exporter writes an
  identity node transform. A clip that began at −20° baked that angle into the node and pushed the
  component’s rest bounds off-axis.
- **`export_optimize_animation_size=False` everywhere.** Collapsing near-equal quaternion keys can
  reduce a full-turn traverse to a static pose; that was T40’s “metadata says 360° but the clip is
  not” finding.
- **Textures are repacked, not reused.** glTF cannot express the sources’ Mix/Glass/ColorRamp node
  graphs, so AO is multiplied into base colour and occlusion/roughness/metallic are packed into one
  ORM image (R=AO, G=roughness, B=metallic). Wheel maps 512–1024²; tank paint 1024/1024/512², tank
  steel 512/512/256². `texture_utils.py` writes PNGs with a local encoder because Blender’s save path
  applies the image datablock’s colour management and would re-encode colour and non-colour maps
  differently.
- **De-badging covers the normal maps (T51).** The source wheel/tyre NORMAL maps embossed the BMW
  cap lettering and the Firestone wordmark/shield; T43 only patched the base colour, so the marks
  shipped. `car_split.py` now patches both maps from one measured region list: the rim cap disc is
  filled with a constant unit normal, the tyre’s four text bands are replaced by per-column median
  unit normals (ribbing survives, letters do not). The final 8-bit base colour is flattened again
  after AO is multiplied in, so the shipped band is near-constant per column — otherwise the AO map
  (unpatched) put 0.05–0.07 of column spread back into a band whose letters were already gone. It is
  not mathematically exact: one base-colour band edge (rows 1140–1620) retains 0.0196 spread and the
  matching normal band 0.0189. `07-verify.ts` decodes the shipped base colour **and normal map** per
  region, decodes the source PNGs, and gates: (a) shipped column spread ≤ 0.03, (b) the source region
  really carried a mark (spread ≥ 0.1), (c) the shipped region is not a downscaled or flipped copy of
  the source.
- **Body roundels are paint, not blackout.** The bonnet/boot roundel islands are raised relief over
  the panel; filling them with the near-black blackout material read as holes in the boot/bonnet
  renders. They now use the untextured body paint material. (The wheel centre cap is a texture fill,
  as above.)
- **Blender’s glTF importer bakes +Y-up into vertex data.** A glTF transform applied to an imported
  object must be conjugated (`C · T · C⁻¹`); applying `C · T` rotates converted geometry a second
  time. This bit the first render pass.
- **The renderer consumes a render plan, not the manifests.** `05-assembly.ts` flattens each
  assembly exactly the way core resolves it (nested definitions expanded, nested `root` ignored,
  clip resolved from group → component → asset) and writes `render-plan-<vehicle>.json`. The Blender
  renderer therefore never re-implements the resolver and cannot disagree with it. `06-render.ts`
  renders every clip of every referenced asset (not only the leaf-selected clip), so the turret’s
  pitch strip — which no leaf selects — is still captured. T65: each strip is posed in the canonical
  rest basis. `clear_scene()` resets the scene frame to 0 before importing (the importer evaluates its
  active action at the current frame), `render_clip_strips()` snapshots every imported node’s
  `matrix_basis` before the first depsgraph update, and `set_active_clip()` restores that snapshot
  after muting the other NLA tracks. Without this the pitch strip inherited the yaw strip’s last
  frame (~178° body yaw) because the pitch clip keys only the gun.
- **Triangulate before export.** The glTF exporter can only generate tangents for tris/quads; the car
  body carries ngons around its arches and window frames, so it exported with no tangents until the
  mesh was triangulated.
- **Brake/caliper textures were replaced, not sub-licensed.** The archive’s brake maps are baked from
  the author’s separate Polestar 1 project (the `.blend` stores absolute
  `D:/FINISHED MODELS/Polestar1_Brakes_Final02` paths). The disc now uses ambientCG MetalPlates013
  (CC0) and the caliper is an untextured painted material, so there is no unevidenced second licence
  hop in the shipped asset.

## Known limitations (kept in the manifests/report too)

- The tank is an authored hard-surface blockout-plus (≈8.7k tri hull, ≈9.1k tri turret+gun, ≈6.5k tri
  road wheel), T-34/85-*inspired*, not a replica. Authored dimensions are disclosed in
  `ATTRIBUTION.md`; the turret roof is ≈2.41 m and the aerial tip ≈2.74 m (real ≈2.45 m roof), and
  the cast silhouette is simplified.
- Track motion is not animated: glTF cannot scroll a UV or rotate a repeating band without a skinned
  chain or hundreds of instanced links. Tracks ship as static runs; wheels, sprockets and idlers spin.
- A leaf can join exactly one animation group, so front wheels use the combined `drive-steer` clip
  rather than separate spin+steer groups (the pure `steer` clip, index 4, remains for parked
  steering), and the combined turret+gun can scrub traverse *or* elevation, not both at once.
- No door/bonnet components for the car: the source shell is one 80k-triangle mesh with no separate
  panels, so hinged animation would require cutting geometry the licence does not clearly invite.
- Car glass is alpha-blended rather than transmissive (KHR_materials_transmission support is not
  universal in the target runtime).
- The tank’s declared assembly bounds are the swept traverse envelope (11.02 m), not the physical
  size (3.04 m); a consumer that frames or culls on those bounds must expect the larger box. The
  rest envelope is reported next to it.
- The wire-spoke rim is source geometry: at close range the thin spokes alias and overlap (a render
  sampling/geometry property, not a texture defect). Not redesigned in T51.
- Texture VRAM is **80.33 MiB gross** across the eight GLBs if each uploads its own embedded images,
  but 24.00 MiB of that is byte-identical steel/paint content shared across files (the car wheel and
  the four tank running-gear GLBs share the steel set; hull/turret share the paint set), so
  **unique content is 56.33 MiB**. `src/vram.ts` deduplicates by embedded-image SHA-256, not by
  name; `08-report.ts` and the bundle provenance both record the groups.

## Findings that cost time (so the next agent does not rediscover them)

- The E30 `.blend` points several images at absolute Windows paths from another project
  (`D:/FINISHED MODELS/Polestar1_...`), and those images load 0×0. Textures are therefore resolved by
  basename from the extracted texture tree, never from the `.blend`’s image datablocks.
- The source car sits 0.91 mm below ground: the tyre’s lowest point is at z = −0.00091 while the axle
  is at z = 0.31069 and the tyre radius is 0.3116. The body is shifted by exactly that delta so the
  contact patch is y = 0.
- Front wheels in the source carry a −28.7° steering rotation; the rear set (`.003` suffix) is
  straight. The extracted wheel is a **right-side** corner (brake disc on −X), so −X instances yaw 0
  and +X instances yaw 180.
- The source scene’s `extras` carry megabytes of third-party add-on state (uvpm3, zen_uv, ZenBBQ).
  `export_extras=False` keeps it out of the assets.
- The tyre brand is **Firestone** (TZ700). T43 mis-attributed it because the source textures
  carry no readable text until they are brightened; the T47 review found the wordmark at source cols
  ≳1848 while the guard rectangle covered only cols 0–1800, and the normal map was never checked.
  Brightening the shipped normals with a row/column scan (`Temp/t51`) and then re-scanning after the
  patch is the reliable way to place the bands: the first estimate missed the text lines at rows
  36–71, 1488–1611, 2380–2447 and 3676–3759, which sat just outside the guessed rectangles.
- The OpenGameArt URL recorded in T43 (`/content/t-34-85`) is a **404**. The submission lives at
  `/content/t-3485`, is by **Lotnik**, is CC0, and the download file happens to be named `Rudy.blend`;
  “by Rudy” was wrong. The page HTML is server-rendered with rotating furniture, so it is archived
  once and pinned (a fresh download may differ and must be re-pinned deliberately).
- Core’s asset URI policy rejects `.`/`..` segments and leading `/`, so manifests must sit **next to**
  their GLBs and reference a bare file name. That is why `*.asset.json` lives in `out/car/` and
  `out/tank/` beside the GLBs.
