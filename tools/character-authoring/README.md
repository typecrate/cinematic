# Character authoring — open-base cinematic people (T34 roster)

Repeatable pipeline that turns pinned MakeHuman/MPFB CC0 assets, generated plate and
the CC0 Universal Animation Library into **three distinct, animation-ready people**:
the published Scarlet Knight, a Forest Ranger and a Harbour Warden. It is
deliberately not wired into app, test or CI builds: a run takes minutes because raw
sources are downloaded, Blender rebuilds MPFB characters and every clip is retargeted
and baked, and raw sources must never enter the repository.

T34 emits **library-ready component GLBs in `Temp/` only**. The roster itself is now
promoted (T70): all 11 people component GLBs are installed under
`public/assets/people/`, their manifests under `assets/library/assets/`, and the three
people roots under `assets/assemblies/`. Authoring still writes nothing to production
trees by itself; `--bundle` + `promotion-plan.json` remain the only promotion route.

## Command

Run every command from the **cinematic package root** (`packages/typecrate/cinematic`
in the monorepo, or the standalone cinematic checkout):

```bash
cd packages/typecrate/cinematic

# Full evidence build for the whole roster (generate + inspect + Blender renders + production-wasm browser gate)
yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t54 --cache Temp/t34/cache

# One person only (`--variant` is repeatable)
yarn vite-node tools/character-authoring/build.ts --generate --variant forest-ranger --workspace Temp/t54 --cache Temp/t34/cache
yarn vite-node tools/character-authoring/build.ts --render --variant harbour-warden --workspace Temp/t54 --cache Temp/t34/cache

# COMPLETE installable promotion bundle: 11 component GLBs + 11 cinematic.asset/v1 +
# 3 cinematic.assembly/v1 + ATTRIBUTION.md + provenance.json + promotion-plan.json
yarn vite-node tools/character-authoring/build.ts --bundle --workspace Temp/t54 --cache Temp/t34/cache

# Manifests only (staging evidence; NOT installable, it contains no GLBs)
yarn vite-node tools/character-authoring/build.ts --manifests --workspace Temp/t54 --cache Temp/t34/cache

# Cheap modes
yarn vite-node tools/character-authoring/build.ts --check   --workspace Temp/t54 --cache Temp/t34/cache
yarn vite-node tools/character-authoring/build.ts --inspect --workspace Temp/t54 --cache Temp/t34/cache
```

- The tool resolves `tools/character-authoring/**`, `public/assets/people/**` and
  every `Temp/` path relative to the cinematic package root, not the caller's shell
  cwd.
- `--workspace` and `--cache` must live under this package's `Temp/` path segment;
  every other output (renders, logs, GLBs, raw `.blend` sources, textures) stays
  there, under `out/<variant>/`.
- Reuse a verified cache instead of re-downloading Blender (377 MB) and the
  MakeHuman/ambientCG/Poly Haven packs (~950 MB total). The cache contents are
  SHA-256-verified on every run.
- All tooling runs on the Vite toolchain (`vite-node`) except Blender itself, which
  is invoked headless with an isolated `HOME`/`XDG_*`/`BLENDER_USER_RESOURCES`/
  `TMPDIR` under the Temp workspace. The Playwright browser profile/temp also live
  under the workspace.
- Blender is always started with `--python-exit-code 1`: without it a failing
  Python script still exits 0 and a stale generation report would be inspected.

## Roster

| Variant | id | prefix | body height | measured GLB height | components |
|---|---|---|---|---|---|
| Scarlet Knight | `scarlet-knight` | `KnightBase` | 1.70 m | 1.7025 m | combined (debug), head, body, armour (full plate), sword |
| Forest Ranger | `forest-ranger` | `Ranger` | 1.66 m | 1.6671 m | combined (debug), head, body, armour (leather bracers) |
| Harbour Warden | `harbour-warden` | `Warden` | 1.80 m | 1.8138 m | combined (debug), head, body, armour (partial dark plate), sword |

`bodyHeightM` is the recipe input measured to the baked body's head top; the measured
GLB height includes hair and boot soles, which is why the warden is 1.8138 m and not
exactly 1.80 m. Both numbers are reported (`roster.json.measuredHeightM`,
`provenance.json.people[].heightM`), and no document claims the rounded value.
T44 replaced the warden's heeled `toigo_ankle_boots_male` with the flat-soled
`culturalibre_male_boots` (verified against the OBJ profile).

Each person is authored from a different macro set, skin source, hair mesh/colour and
outfit family; the *mesh modules* (boots, eyes, brows, lashes, teeth) and the
53-joint rig are deliberately shared, which is the reusable-assembly point.

## Pinned inputs and cache-only rule

`recipe/assets.download.lock.json` is the only download authority: Blender 4.5.17,
MPFB 2.0.18, the MakeHuman system/skins/shirts/shoes packs, ambientCG Leather026 and
Metal009, Poly Haven terlenka, and the **UAL1 Standard animation GLB**. Every file is
size- and SHA-256-verified; zip members are selected by exact member name and hash.

The UAL source is the CC0 Universal Animation Library 1 Standard: 43 hand-keyed clips
on a 65-joint UE-style skeleton at 30 fps. The citation/licence authority is the
official Quaternius project page
<https://quaternius.com/packs/universalanimationlibrary.html> (CC0-1.0); the lock's
URL is a **byte-pinned community mirror** of the `UAL1_Standard.glb` export, because
the official pack is a zip download without a stable per-file URL. The mirror bytes are
pinned by size (7,618,436 B) and SHA-256
(`69591853d817488edaa8fd9bf8fc1d821eaeaf789f8627b3cd23b41c4ed67997`). It is **not**
mocap and does not make the result photoreal.

`recipe/character.recipe.json` (schema v2) keeps the published knight recipe at its
top level and adds:

- `texturePipeline` — the offline tint/resize/ORM steps as data, so a variant can swap
  garment atlas, hair/eye/brow maps and PBR family without a code change;
- `animation` — the shared clip table (measured source durations), mapping policy
  (case-insensitive, root/pelvis bones, ignored source leaf bones) and source artifact;
- `variants[]` — per-variant overrides (`character`, `assets.items`,
  `texturePipeline`, `materials`, `nodeMaterials`, `components`, `armour`, `export`,
  `animation.clips`). `lib/variants.ts` merges one override over the base and
  validates it exactly like the T26 single-knight recipe (prefix, component
  partition, alpha policy, clip table).

Raw MPFB assets (`.mhclo`/`.mhmat`/OBJ/PNG), the UAL mannequin, generated source
`.blend` files and texture intermediates never leave `Temp/`.

## What the pipeline does

1. Verifies the cache/toolchain and every input path.
2. Builds the MPFB base for the variant (macros, skin, 53-joint rig, hair/garments via
   MHCLO), measures and normalizes height, generates the optional pleated skirt and
   fringe, and bakes masks/subdivision/shape keys on the export copy.
3. **Corrects the post-macro height**: MPFB applies macro targets as shape keys, so the
   pre-rig normalization cannot hit the declared height exactly (the T26 knight landed
   0.15 % high; its bytes are kept). One uniform scale is applied to the export copy
   only when the baked height misses the recipe by more than 0.5 %.
4. Pushes garments outside the body surface (with an optional per-variant depth cap and
   a linear taper at the cap), pushes a boot outside the trouser it covers, pulls a
   limits influences to 4 and grounds the character (feet at 0) while keeping the root
   identity.
5. Bisects the body at the neck into head/body and triangulates the cut ring.
6. Builds the variant's held arming sword (`scripts/sword.py`) in the final hand
   coordinates: one mesh, three material slots, rigid weight 1.0 on the hand bone, tip
   checked above the floor and re-checked across every clip by the envelope assertion.
7. Builds the variant's armour through T24's canonical
   `build_knight_armour(body, armature, materials, config)` against a temporary merged
   clothed-surface fit proxy, renames `Armour_*` → `<Prefix>_Armour_*` without touching
   bones, materials or transforms, and deletes the proxy. The ranger and warden reuse
   the same builder with different piece sets, materials, clearances and pauldron style.
8. Proves skinning (upper arm, head, draped garment, armour upper arm, sword hand),
   measures clearances with a depth/border triage, and validates every object (rig,
   rigid weights, UVs, materials).
9. **Retargets the UAL clips** onto the exported armature (`scripts/ual_retarget.py`),
   bakes one action + one NLA track per clip, measures ground contact, drift, loop
   seams, the character *and per-component* animated bounds envelopes, and checks armour
   clearance on sampled animated frames.
10. Exports the variant's component GLBs (with the identical clip list in each file),
    strips scale and root channels, canonicalizes tangents and inspects the bytes.
11. Renders the re-imported GLBs from the bind pose (stills + one frame per clip + walk
    contact frames), emits hidden-library-ready `cinematic.asset/v1` / `cinematic.assembly/v1`
    manifests, and loads the animated set through the production cinematic wasm.

## Retarget

The source is a T-pose mannequin; the target is an A-pose 53-joint rig, so a local
rotation copy would bake the bind-pose difference into every frame. The retarget
applies the **world-space rotation delta from the source rest pose** to the target rest
pose (`Q = C · (P_src · R_src⁻¹) · C⁻¹`, with `C = B⁻¹A` cancelling the two armature
object transforms), which works for any target proportions. Bone lengths and bind pose
survive; the pelvis translation (bob/sway) is copied and scaled by the skeleton height
ratio.

Per clip the bake also:

- removes any linear pelvis drift (in-place clips must not walk off their mark);
- ground-corrects with **one constant offset per clip** so the deepest foot contact
  matches the rest contact height (no per-frame cheating);
- closes the loop smoothly: the source's own seam (measured 0.7–1.2° on these clips) is
  distributed over the whole clip so frame T equals frame 0 exactly; the absorbed angle
  is reported;
- never keys the root bone, and translation is only ever an offset plus the pelvis
  curve (the GLB inspector checks that no other bone translates).

Clip durations come from the measured source clips at 30 fps: `idle` 2.500 s, `walk`
1.333 s, `run` 0.933 s, `sword_idle` 1.667 s, `formal_walk` 1.333 s. The knight uses
`idle/walk/run/sword_idle`, the ranger `idle/walk/run/formal_walk`, the warden
`idle/walk/run/sword_idle`.

## Assembly contract (T44, core-native)

The runtime contract is now the actual core formats, not a bespoke metadata block.
`build.ts --manifests` (also run at the end of `--generate`/`--all`) writes a
hidden-library staging tree under `Temp/<workspace>/promotion/`:

- `assets/library/assets/<variant>-<component>.json` — one **`cinematic.asset/v1`** per
  component (head, body, armour, sword). `controllable: false` (possession belongs to
  the assembly root), `source.animation.clip` = the `idle` index, and `bounds` = the
  per-component **animation envelope**: the rest AABB unioned with every sampled frame
  of every clip for that component's meshes. Rest bounds alone would clip a walk or a
  sword-swing, so they are never used as the declared box. T66 installs these under the
  dashboard's **hidden library channel** (`assets/library/assets/**`), so the components
  register silently and never become sidebar rows; `assets/catalog/` stays for optional
  visible single-asset rows (only boombox/rigged-figure after promotion).
- `assets/assemblies/<variant>.json` — one **`cinematic.assembly/v1`** per person. The
  assembly root is the possessable entity (`controllable: true`); the components are
  identity-placed children (all files come from one armature in one coordinate frame).
  Every component joins one shared group named `idle`, declared once with
  `clip = <idle index>`, `play: true`, `repeat: true`. No per-component clip override is
  needed because every component carries the identical ordered clip list; a group is the
  supported mechanism and per-leaf `animation` is mutually exclusive with it.
- `assets/people/ATTRIBUTION.md` + `provenance.json` — public-ready attribution with the
  measured heights, component hashes and the catalog provenance block.
- `promotion.json` — the exact mapping of variant → assembly id → component asset ids.

The offline `combined` GLB is deliberately **absent** from the manifests: the modular
assembly is the runtime entity, and promoting the combined file would create a second
possessable representation of the same person. It remains debug/reference evidence.

Every manifest is validated against the real `cinematic-core` parser and resolver
(`parse_library_asset_json`, `parse_assembly_json`, `AssemblyLibrary::register_*`,
`resolve_assembly`), not a look-alike; see the report for the validator output.

The older `out/roster.json` / `out/<variant>/assembly.json` blocks remain for existing
consumers, with the T44 corrections: `animationGroup` is the shared `idle` group,
`defaultClipIndex` is explicit, and `publishedVariant` is a structured statement
(T26 static bytes vs the Temp-only animated rebuild) instead of a bare id.

## T44 content corrections

| Defect | Fix |
|---|---|
| `sword_idle` clip with no sword node / "downward longsword" copy | Real held prop (`scripts/sword.py`): tapered 0.55 m lens blade, crossguard, leather grip, faceted pommel; rigid weight 1.0 on `hand_r`; its own component in scarlet + warden; included in the combined reference. The short blade is deliberate: a 0.78 m longsword drove its tip through the floor in the crouched `sword_idle` pose. The character-wide animated envelope check (floor ≥ −2 cm) is the automated guard. |
| No core-native assembly contract | `cinematic.asset/v1` per component + `cinematic.assembly/v1` per person with per-component animation envelopes and one `idle` group (above). |
| Warden shoulder rings | `pauldron_style: "shell"` — overlapping dome plates over the shoulder instead of bands encircling the arm. The band style stays the default so the published knight bytes are unchanged. |
| Warden female heels | `toigo_ankle_boots_male` is heeled (verified in the OBJ profile and a side render); replaced with flat-soled `culturalibre_male_boots`. |
| Warden female-looking nails | `nailTint` texture step darkens the pale painted nail highlights in the skin diffuse (luminance rule, documented approximation; retouched pixel count is reported). |
| Warden blank eyes | `brownlight_eye.png` replaces `grey_eye.png` (the grey iris read as white at close distance). |
| Warden 41 cm suit push | `pushMaxDepthM` cap: a vertex far inside the target is an inner shell/collar piece, not a tight-fit poke-through; the push now skips it instead of tearing a flap. T50 tapered the boundary (`push_outside_surface`): full correction only for 0..margin of penetration, linear falloff to zero at the cap. The hard cut-off had left a serrated fold across the warden's upper back where 3,146 projected vertices bordered 5,908 skipped ones; the report now records `taperedVertices` next to `moved`/`skippedDeepVertices`. |
| Warden suit still folded after the taper | T50 removed the push for the warden's suit entirely: the stock `male_casualsuit01` fit is already clear of the body, so the push itself was the artefact (verified by a no-push rebuild whose back view is clean — `Temp/t50/probe/ws`). The variant's `garments.suit` now carries no `pushMarginM`. |
| Warden dark flap at the outer boot ankles | T50: the dark tongue at the outer ankle is the **stock boot mesh itself** — rendering the boots with the trouser deleted shows the same flap (`Temp/t50/probe/layers/layer-boots.png`), so it is a stock leather fold, not cloth poking through. It is only readable at ~3x zoom; the boot ratio 0.3 → 0.42 and the trouser ratio 0.6 → 0.8 keep the body at ~113k triangles (budget 120k) and preserve the shaft silhouette. |
| Warden height vs "1.80 m" claim | Roster/report/README state the measured value next to the 1.80 m recipe body height; no document rounds it to 1.80 m. The measured total is 1.8138 m on the shipped bytes (it moved 0.1 mm from 1.8139 m when T50 changed the boot decimation, because the boot sole sets the lowest point, which sets the ground shift). |
| Ranger 279,860-triangle body | `export.maxSubdivLevels: 1` for the ranger (MPFB baked its casual suit at render level 2); the published knight keeps its T26 levels. |
| Missing provenance/attribution, wrong UAL citation | `ATTRIBUTION.md` + `provenance.json` emitted per build; every manifest carries `provenance.license/author/url/attribution`; the animation source cites the official Quaternius CC0 page, with the mirror described as a byte-pinned rehost. |

### T50 completion

T44 stopped before the lint/verify tail, so T50 closes the remaining items:

- `yarn lint:strict` (and the focused profile on `tools/character-authoring`) was still
  failing on the one loose `!=` in `writeManifestBundle`. It is now an explicit
  null/undefined assert, and the validated envelope value is reused for the manifest
  context instead of reading the property a second time.
- The clearance triage gained the border/interior depth histograms (`Clearance triage`).
- The garment fit gained the depth taper and dropped the warden's suit push, which removed
  his serrated back fold without touching the published knight's bytes (`Warden 41 cm suit
  push`, `Warden suit still folded after the taper`).
- The component render pass gained the light backdrop and component-relative framing
  (`Render evidence framing`), so the armour-only stills show the plate design.
- The whole roster was rebuilt end to end from the warm cache in `Temp/t50` and the
  emitted manifests re-resolved by `cinematic-core` (`Manifest validation`).

## Manifest validation (T44)

The emitted manifests are *parsed and resolved by `cinematic-core` itself*, not by a
TypeScript look-alike. The validation is a small scratch cargo crate (it is not a
workspace member and must not become one: the package's Cargo workspace is owned by the
engine tasks). Recreate it under `Temp/` with its own `[workspace]`, a path dependency
on `crates/core`, and call:

```rust
parse_library_asset_json(&text)      // every cinematic.asset/v1 file
parse_assembly_json(&text)           // every cinematic.assembly/v1 file
library.register_asset(asset)?;      // duplicate/conflict rejection
library.register_assembly(file)?;
resolve_assembly(&library, &file)?;  // nested expansion, group merge, derived bounds
```

The T44 run resolved `cinematic.person.scarlet-knight` (4 leaves),
`cinematic.person.forest-ranger` (3) and `cinematic.person.harbour-warden` (4) with the
group `idle` at clip 0; the exact command and output are in the task report.

## Clearance triage

The 4 mm radial probe counts a plate vertex whenever cloth is within 4 mm outside it.
That is a *presence* probe, so the rim of a solidified plate grazes by construction.
The generation report therefore records, for the static fit and for every sampled
animated frame, the hit-depth histogram (`≤0.5/≤1/≤2/≤4 mm`) and whether the hit vertex
is on the plate border (short solidify rim edges) or on the interior. Interior hits
deeper than 2 mm are the real interpenetration signal; the visual renders remain the
authority. T44 also fixed the animated denominator: T34 added the "cloth within 4 mm"
count to `tested`, so the published `137/330` ratio double-counted samples; the report
now separates `nearClothVertices` from `tested`.

T50 makes the disclosure exact instead of leaving the reviewer to subtract: the depth
buckets are now emitted three times — `occlusionDepthBins` (all hits),
`occlusionDepthBinsBorder` (rim) and `occlusionDepthBinsInterior` (plate interior).
`occlusionDepthBinsInterior.le4mm` is therefore the literal count of interior plate
vertices with cloth standing more than 2 mm proud of the plate face, at rest and at the
worst sampled animated frame. The static and animated warnings quote it next to the raw
count. The buckets are exclusive, so the four bins sum to the reported hit count.

## Render evidence framing (T50)

The stale T44 armour-only evidence could not be used for review: the ranger's leather
bracers and the warden's dark plate are near-black on the dark studio backdrop, and the
height-only camera fit cropped the warden's pauldron shells. Component-only files
(`head`/`body`/`armour`/`sword`) are now framed by their widest axis, and the **armour**
stills additionally render on a light mid-grey backdrop with a lifted fill/rim rig; the
component `armour-close` / `legs-close` / `posed-joints-close` shots frame the plates
themselves instead of a character torso ratio that does not exist in a plate-only file.
Only the armour gets the light backdrop: the head/body/sword stills were already
correctly exposed on the dark studio and clip on a bright one (measured on the scarlet
head close-up). The combined reference and the assembled set keep the unchanged dark look.

## Determinism

Byte hashes of armour-bearing GLBs are not stable: Blender's glTF exporter splits
tangent-space seam vertices differently across identical runs, and T24's bevelled/
solidified plates re-triangulate a few boundary quads between hosts (+52 tris on
188,726 measured here). The inspector therefore records two fingerprints: a 0.1 mm
`structuralSha256` (repeat builds on one host) and a 1 mm `coarseStructuralSha256`
(host-to-host, and the one compared with the published set). Head and body must match
the published set at 1 mm + exact totals; armour/combined are reported with the
measured delta instead of failing, because the shared body/garment pipeline is what
T26 certified.

## Promotion bundle (T54/T66)

`--bundle` writes the artifact a promotion step installs. The layout mirrors the install
targets, so `<bundle>/<target>` maps 1:1 onto `<target>` and nothing has to be renamed.
T66 routes the 11 component manifests into the **hidden library channel**; the 3 assemblies
remain user-facing roots and `assets/catalog/` contains no component manifest:

```
Temp/<workspace>/bundle/
  assets/library/assets/<variant>-<component>.json 11 × cinematic.asset/v1 (hidden definitions)
  assets/assemblies/<variant>.json                3 × cinematic.assembly/v1
  public/assets/people/<variant>-<component>.glb 11 × component GLB (byte-identical copies)
  public/assets/people/ATTRIBUTION.md            public attribution + quality claim
  public/assets/people/provenance.json           provenance/v4 (bounds sampling, ground, retouch, caps)
  promotion-plan.json                            install / replace / remove / keep + placement + verification
```

`promotion-plan.json` is the contract for the installer:

- `placement` — identity-rooted assemblies. The T26 `(29,0,6)` offset is deliberately not
  reproduced: scene placement belongs to the runtime, and baking it into the asset would
  make the modular components disagree with the combined reference.
- `install` / `replace` — one row per bundle file with `from`, `to`, `sha256`, `bytes`,
  `action` and (for replace) the current target hash, so a promotion can be verified
  before and after.
- `remove` — the legacy files that must not survive: `assets/catalog/scarlet-knight.json`
  (id collision with the new assembly, static bounds, no animation, hard-coded
  `(29,0,6)`), the three old visible component catalogs
  `assets/catalog/scarlet-knight-<head|body|armour>.json` (their ids move to hidden
  `assets/library/assets/…` definitions, so keeping them would duplicate ids and add
  three sidebar rows) and `public/assets/people/scarlet-knight.glb` (unreferenced
  offline combined). `idCollisions` spells out every old→new id mapping.
- `keep` — files the installer must not touch. The promoted tree has **no keep rows**:
  `assets/catalog/` is empty and the old `models/people/*.json` display manifests are
  engine test fixtures under `crates/core/tests/fixtures/models/people/`, outside every
  install target.
- `verification` — the bundle's own checks (every library asset URI resolves to a GLB
  inside the bundle, every assembly component id exists, 0 component manifests under
  `assets/catalog/`, 11 under `assets/library/assets/`, 3 assemblies) plus the
  core-validator procedure.
- `manualSteps` — the follow-ups a promotion needs: dashboard wiring verification,
  re-running the catalog/smoke checks after install, and legacy cleanup (the T70/T71
  update already pins the 13 assemblies and 58 hidden definitions).

The bundle is written under `Temp/` only; `--bundle` never touches `public/` or
`assets/`. `--promote` remains the legacy single-variant path (published variant only, no
manifests) and is not the roster promotion route.

## Accuracy: bounds, ground, textures, nails (T54/T64)

- **Animated bounds.** Declared bounds are `rest AABB ∪ animated envelope` measured on the
  shipped skinning at **every integer frame of every clip** (76/41/29/51 frames on the
  warden). The T44 10-frame sample missed up to 8.6 mm between samples, which is enough to
  clip a foot or a sword tip. `provenance.json` carries `containsAnimated: true` and the
  per-clip sample counts; `cinematic.asset/v1` has no such field (core's `AssetFile` denies
  unknown fields), so the flag is recorded in provenance next to the bytes.
- **Ground contact.** The retarget's own contact metric is bone-based, so a pointed or
  rolled foot left the boot sole below the floor (T53 measured 8.6 mm scarlet run, 3.6 mm
  ranger run, 2.8 mm warden walk). `clamp_mesh_ground` measures the lowest evaluated mesh
  vertex on every frame and lifts the clip by ONE constant pelvis offset (never per frame,
  root still unkeyed, loop closure intact), then re-measures. Per-clip before/after values
  are in `generation-report.json → animation.groundClamp` and in `ATTRIBUTION.md`.
- **Texture caps.** `export.componentTextureSizes` caps one component at a time (body skin
  1K, sword 512, armour 1K) by exporting `@<cap>` material clones with downscaled maps; the
  head keeps 2K because the head close-up is the hero shot and the combined reference keeps
  full resolution. VRAM per modular person drops from 177.7 → 133.7 MiB (knight, −24.77%),
  129.7 → 97.7 MiB (ranger, −24.68%) and 156.0 → 112.0 MiB (warden, −28.21%). The offline
  combined reference is excluded from both sides of that comparison.
- **Nail retouch.** The T44 global luminance rule (98,087 texels, including palms and
  soles) is **removed**, not tuned: `textureRetouch.nails` rasterizes the UV triangles of
  the **distal finger bones only** (`*_03_*`) into a mask and retints painted-pale texels
  inside it. The T54 `ball_*` toe half matched boot toe-cap UV islands (the exported skin
  has no `ball_*` faces), so it was inert and is gone; the warden's toenails sit under
  boots and are not retouched. The tint is applied in the map's stored sRGB encoding with
  strength 1.0, so the 2K shipped texels are exactly `#6B4A3A` (T54 linearised the target and
  shipped `#3C2218`); the body's declared 1K cap resamples them to about
  `(110, 76, 59)`, and the ATTRIBUTION row records the measured mean RGB next to the
  documented hex. The mask has no dilation: every changed texel lies inside a shipped
  skin-material face (verified against the body/head GLB UVs). The warden retouch is 26,841 → 11,225 mask texels / 5,861 → 4,465 tinted
  texels of 4,194,304, with the mask PNG and the retouched map under
  `out/<variant>/textures/`.

## Quality claim and limitations

Delivered: three visibly distinct adults from pinned CC0 sources, each as head + body +
armour component GLBs **plus a real held arming sword on the knight and warden**, one offline
combined debug reference, the identical retargeted UAL clip list in every component, verified
world-space retarget error, ground-clamped clips (clips that dipped were lifted by one
constant pelvis offset; the residual idle dips are 0.0741 mm scarlet / 0.0734 mm ranger,
inside the 0.5 mm tolerance and disclosed per clip), zero forward drift, loop seams closed
to 0°, per-component animated bounds that contain the animation, library-ready
`cinematic.asset/v1` / `cinematic.assembly/v1` manifests validated by the real core parser,
an installable promotion bundle, and Blender/browser evidence.

Real-time cost: the published knight body stays at 49,092 triangles; the ranger body is
86,660 (from 279,860) and the warden 112,976 (from 197,696) after export decimation. VRAM
per modular person is 133.7 / 97.7 / 112.0 MiB (see the texture caps above).

Not delivered / not certified: **photorealism**. Faces remain stock MakeHuman geometry with
painted brows, card-based hair and flat skin (no pore normal map); the UAL clips are
hand-keyed library animation, not mocap, so "photo-real animation" is not claimed. The nail
retouch is a UV-mask retouch of painted texels, not painted geometry. Armour clearance is
measured by a 4 mm radial presence probe with 4 sampled frames per clip, so plate-rim grazes
are reported with their depth/border breakdown instead of being claimed as zero. No
promotion into the real tree, no engine-side assembly instantiation, no LOD/KTX2, no cloth
simulation.
