# Character authoring — open-base cinematic people (T34 roster)

Repeatable pipeline that turns pinned MakeHuman/MPFB CC0 assets, generated plate and
the CC0 Universal Animation Library into **three distinct, animation-ready people**:
the published Scarlet Knight, a Forest Ranger and a Harbour Warden. It is
deliberately not wired into app, test or CI builds: a run takes minutes because raw
sources are downloaded, Blender rebuilds MPFB characters and every clip is retargeted
and baked, and raw sources must never enter the repository.

T34 emits **library-ready component GLBs in `Temp/` only**. Nothing is promoted to
`public/assets/people` in this task; the published knight set from T26 is untouched.

## Command

Run every command from the **cinematic package root** (`packages/typecrate/cinematic`
in the monorepo, or the standalone cinematic checkout):

```bash
cd packages/typecrate/cinematic

# Full evidence build for the whole roster (generate + inspect + Blender renders + production-wasm browser gate)
yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t34 --cache Temp/t34/cache

# One person only (`--variant` is repeatable)
yarn vite-node tools/character-authoring/build.ts --generate --variant forest-ranger --workspace Temp/t34 --cache Temp/t34/cache
yarn vite-node tools/character-authoring/build.ts --render --variant harbour-warden --workspace Temp/t34 --cache Temp/t34/cache

# Cheap modes
yarn vite-node tools/character-authoring/build.ts --check   --workspace Temp/t34 --cache Temp/t34/cache
yarn vite-node tools/character-authoring/build.ts --inspect --workspace Temp/t34 --cache Temp/t34/cache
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

| Variant | id | prefix | height | components |
|---|---|---|---|---|
| Scarlet Knight | `scarlet-knight` | `KnightBase` | 1.70 m | combined, head, body, armour (full plate) |
| Forest Ranger | `forest-ranger` | `Ranger` | 1.66 m | combined, head, body, armour (leather bracers) |
| Harbour Warden | `harbour-warden` | `Warden` | 1.80 m | combined, head, body, armour (partial dark plate) |

Each person is authored from a different macro set, skin source, hair mesh/colour and
outfit family; the *mesh modules* (boots, eyes, brows, lashes, teeth) and the
53-joint rig are deliberately shared, which is the reusable-assembly point.

## Pinned inputs and cache-only rule

`recipe/assets.download.lock.json` is the only download authority: Blender 4.5.17,
MPFB 2.0.18, the MakeHuman system/skins/shirts/shoes packs, ambientCG Leather026 and
Metal009, Poly Haven terlenka, and the **UAL1 Standard animation GLB**. Every file is
size- and SHA-256-verified; zip members are selected by exact member name and hash.

The UAL source is the CC0 Universal Animation Library 1 Standard: 43 hand-keyed clips
on a 65-joint UE-style skeleton at 30 fps. Its official project page and the pinned
mirror URL are recorded in the lock's `provenance`; the mirror bytes are pinned by
size (7,618,436 B) and SHA-256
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
4. Pushes garments outside the body surface, limits influences to 4 and grounds the
   character (feet at 0) while keeping the root identity.
5. Bisects the body at the neck into head/body and triangulates the cut ring.
6. Builds the variant's armour through T24's canonical
   `build_knight_armour(body, armature, materials, config)` against a temporary merged
   clothed-surface fit proxy, renames `Armour_*` → `<Prefix>_Armour_*` without touching
   bones, materials or transforms, and deletes the proxy. The ranger and warden reuse
   the same builder with different piece sets, materials and clearances.
7. Proves skinning (upper arm, head, draped garment, armour upper arm), measures
   clearances, and validates every object (rig, rigid weights, UVs, materials).
8. **Retargets the UAL clips** onto the exported armature (`scripts/ual_retarget.py`),
   bakes one action + one NLA track per clip, measures ground contact, drift, loop
   seams and the animated bounds envelope, and checks armour clearance on sampled
   animated frames.
9. Exports the variant's component GLBs (with the identical clip list in each file),
   strips scale and root channels, canonicalizes tangents and inspects the bytes.
10. Renders the re-imported GLBs (stills + one frame per clip + walk contact frames) and
    loads the animated combined reference through the production cinematic wasm.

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

## Module contract for the future assembly runtime (T32/P0)

- `out/roster.json` — the three people: id, prefix, animation group, default clip,
  component URIs and clip lists.
- `out/<variant>/assembly.json` — the same block per person.
- Components of one person share the exact joint order, inverse bind matrices, root
  identity and clip list. Start every component of a person at the same clip and time.
- Clip order is part of the contract; the browser/browser manifest selects a clip by
  index, so use the index from `roster.json`.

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

## Quality claim and limitations

Delivered: three visibly distinct adults from pinned CC0 sources, each as head + body +
optional armour component GLBs plus an offline combined reference, with the identical
retargeted UAL clip list in every component, verified world-space retarget error,
ground contact, zero forward drift, loop seams closed to 0°, conservative animated
bounds envelopes, and Blender/browser evidence.

Not delivered / not certified: **photorealism**. Faces remain stock MakeHuman geometry
with painted brows, card-based hair and flat skin (no pore normal map); the UAL clips
are hand-keyed library animation, not mocap, so "photo-real animation" is not claimed.
No runtime assembly, no catalog promotion, no LOD/KTX2, no cloth simulation.
