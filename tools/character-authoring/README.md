# Character authoring — open-base cinematic knight

Repeatable pipeline that turns pinned MakeHuman/MPFB CC0 assets plus generated plate
into the published Scarlet Knight GLB set. It is deliberately not wired into app,
test or CI builds: a run takes seconds only because the caches are warm, and raw
sources must never enter the repository.

## Command

Run every command from the **cinematic package root** (`packages/typecrate/cinematic`
in the monorepo, or the standalone cinematic checkout):

```bash
cd packages/typecrate/cinematic

# Full evidence build (generate + inspect + Blender renders + production-wasm browser gate)
yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t26 --cache Temp/t26/cache

# Publish the four inspected GLBs into this package's public/assets/people
yarn vite-node tools/character-authoring/build.ts --promote --workspace Temp/t26 --cache Temp/t26/cache

# Cheap modes
yarn vite-node tools/character-authoring/build.ts --check   --workspace Temp/t26 --cache Temp/t26/cache
yarn vite-node tools/character-authoring/build.ts --inspect --workspace Temp/t26 --cache Temp/t26/cache
```

- The tool resolves `tools/character-authoring/**`, `public/assets/people/**` and
  every `Temp/` path relative to the cinematic package root, not the caller's
  shell cwd.
- `--workspace` and `--cache` must live under this package's `Temp/` path segment;
  every other output (renders, logs, GLBs, raw `.blend` sources, fit proxies)
  stays there.
- Reuse a verified previous cache instead of re-downloading Blender (377 MB) and
  the MakeHuman packs. Because the default command runs inside the package, point
  `--cache` at a package-local cache path and link an existing verified cache
  there once, for example from the monorepo:
  `mkdir -p Temp/t26 && ln -s ../../../../../Temp/t23/cache Temp/t26/cache`.
  The target is resolved relative to the link location (`Temp/t26/`), not the
  shell cwd. The cache contents are SHA-256-verified on every run; the symlink
  itself is disposable.
- There is no unarmoured export mode: the `body` component is the headless
  body+clothes debug view, and the four final files always include the plate.
  `--with-armour` is still accepted so older command lines keep working.
- All tooling runs on the Vite toolchain (`vite-node`) except Blender itself, which
  is invoked headless with an isolated `HOME`/`XDG_*`/`BLENDER_USER_RESOURCES`/
  `TMPDIR` under the Temp workspace. The Playwright browser profile/temp also
  live under the workspace.

## Pinned inputs and cache-only rule

`recipe/assets.download.lock.json` is the only download authority: Blender 4.5.17,
MPFB 2.0.18, the MakeHuman system/skins/shirts/shoes packs, ambientCG Leather026
and Metal009, and Poly Haven terlenka. Every file is size- and SHA-256-verified;
zip members (material maps) are selected by exact member name and hash. No asset
outside the lock is fetched, and the Vulkan/terrain/cloth packs T22 evaluated stay
excluded.

The recipe (`recipe/character.recipe.json`) is data: body macros, the 53-joint
`game_engine` rig, garments, hair policy, PBR materials, the component partition,
armour config (clearances, pieces, fit) and the four output names. Adding a map or
piece is a recipe/lock edit, not a code rewrite.

Raw MPFB assets (`.mhclo`/`.mhmat`/OBJ/PNG), the generated source `.blend`, the
debug base and the temporary armour fit proxy never leave `Temp/`. Only the four
final GLBs, `ATTRIBUTION.md` and `provenance.json` are promoted; the armour module
itself lives in the tracked package at
`tools/character-authoring/armour.py`.

## What the pipeline does

1. Verifies the cache/toolchain and every input path.
2. Builds the MPFB base (macros, skin, 53-joint rig, hair/blouse/boots via MHCLO),
   measures and normalizes height, generates the pleated skirt, and bakes
   masks/subdivision/shape keys on the export copy.
3. Pushes the blouse/skirt/boots outside the body surface, limits influences to 4
   and grounds the character (feet at 0) while keeping the root identity.
4. Bisects the body at the neck into head/body and triangulates the cut ring.
5. Builds the armour through T24's canonical
   `build_knight_armour(body, armature, materials, config)` against a temporary
   merged clothed-surface fit proxy (body + blouse + skirt + boots) at final
   height, then renames `Armour_*` → `KnightBase_Armour_*` without touching bones,
   materials or transforms, and deletes the proxy.
6. Proves skinning (upper arm, head, skirt thigh, armour upper arm), measures
   clearances, and validates every object (rig, rigid weights, UVs, materials).
7. Exports `scarlet-knight.glb` (combined) plus head/body/armour with select-only
   selection sets, then canonicalizes tangents and inspects the shipped bytes.
8. Renders the re-imported GLBs in Blender and loads them through the production
   cinematic wasm in a scratch Chromium.

## Determinism

Byte hashes of armour-bearing GLBs are not stable: Blender's glTF exporter splits
tangent-space seam vertices differently across identical runs, while positions,
triangles and materials are identical. The inspector therefore records a
geometry-only `structuralSha256` (sorted triangle/position multiset per mesh and
material) and `--inspect` fails if a published set no longer matches it. Two fresh
generations produced identical fingerprints for all four files.

## Quality claim and limitations

Delivered: a coherent open-base cinematic adult female knight — MPFB face/body,
ivory knit blouse, navy knife-pleated skirt, dark leather boots, long burgundy
hair, and fitted satin-brushed steel plate (ambientCG Metal009) with gorget,
cuirass, layered pauldrons, couters/vambraces, gauntlets, faulds, tassets,
poleyns and greaves — as combined + head + body + armour GLBs with exact component
union, shared inverse bind matrices, identity root, valid UV/tangent/PBR/alpha and
no cameras/lights/helpers/nude meshes. The breastplate bust clearance is
calibrated to torso level (18 mm) with a 0.15 sweep so it reads as a fitted
cuirass rather than moulded cups; this is a recipe-only adjustment.

Not delivered / not certified: **photorealism**. The stock MakeHuman face and body,
flat skin (no pore normal map), card-based hair shell, painted brows, approximated
tucked blouse, plate-scale surface wobble, flat tasset cards and a narrow front
greave seam remain. There is no animation, facial morph, LOD, KTX2, cloth
simulation or strand hair. The renderer adapter's hard warm key plus strong cool
ambient makes vertical blouse surfaces read grey at runtime; isolated body/armour
browser captures prove that is lighting, not corrupted assets. External GLBs still
report no measured vertex/triangle metrics in the dashboard.

See `public/assets/people/ATTRIBUTION.md` for source licences (MakeHuman/MPFB
tooling GPL vs CC0 exported assets, ambientCG/Poly Haven CC0, generated plate)
and `provenance.json` for the published hashes and metrics. Published provenance
paths are package-relative; no developer checkout path is written there.
