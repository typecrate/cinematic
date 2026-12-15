# Scarlet Knight — attribution and provenance

Four final GLBs live in this directory:

| File | Contents |
|---|---|
| `scarlet-knight.glb` | combined actor: head + body (blouse, skirt, boots) + fitted plate armour |
| `scarlet-knight-head.glb` | head/neck split, eyes, brows, lashes, teeth, long burgundy hair |
| `scarlet-knight-body.glb` | headless body, ivory knit blouse, navy pleated skirt, dark leather boots |
| `scarlet-knight-armour.glb` | plate armour only, with the shared 53-joint armature and no body |

All four are exported from **one source scene, one 53-joint `game_engine`
armature, one identity root and one set of coordinates**. `provenance.json` (next
to this file) records the exact SHA-256 and byte count of each published GLB,
plus the recipe/download-lock hashes and the per-file geometry/texture metrics.

Human-readable catalogue rows are in `../../../assets/catalog/scarlet-knight*.json`
(`cinematic.asset/v1`, group `cinematic.people`). The older
`models/people/scarlet-knight*.json` files are the **legacy procedural
low-poly placeholder**; they are kept for backward compatibility, not as the
cinematic deliverable.

## Licences of the sources

- **MakeHuman base mesh, rig, hair, blouse, boots, skin and helper assets:** CC0 1.0
  Universal. The stock assets used here all ship under CC0 in the MakeHuman system
  asset pack, `skins01`, `shirts01` and `shoes01` (skin: *toigo_light_skin_with_natural_makeup*
  by MargaretToigo; blouse: *toigo_fisherman_sweater*; boots: *culturalibre_heroine_boots_1*;
  hair: *long01*).
- **Blender and the MPFB (MakeHuman Plugin for Blender) add-on:** GPL-family
  tooling. They are **not redistributed** with these assets. The
  MakeHuman↔MPFB split is: the tools are GPL/AGPL software, while the *exported
  meshes, textures and .glb files* produced from the CC0 asset libraries remain
  CC0. No GPL code, script or binary is shipped inside the GLBs.
- **Plate steel:** ambientCG **Metal009**, CC0 1.0 (operator/author Lennart Demes;
  ambientCG publishes no per-asset author field). Page
  <https://ambientcg.com/a/Metal009>; the pinned archive is
  `https://ambientcg.com/get?file=Metal009_2K-JPG.zip` (16,660,145 bytes,
  SHA-256 `6f79f53d5073e65707c5765316fa9257f4604e1790093be5a51ed8226761a7f0`,
  computed here because ambientCG publishes no checksum). Shipped maps are
  downscaled to 1K `baseColor`/OpenGL-normal/ORM.
- **Boot leather:** ambientCG **Leather026**, CC0 1.0 (1K JPG archive). Used by
  the T23 base boots and reused by the armour side straps.
- **Skirt fabric:** Poly Haven **terlenka**, CC0 1.0 (1K diffuse/normal/ARM).
- **Generated plate geometry:** authored by `tools/character-authoring/armour.py`
  in this repository (fitted, watertight solidified shells, rigid bone weights,
  authored UVs). It is an original generated work dedicated CC0 1.0; it is not a
  third-party armour model.
- **No CC-BY content is included in this knight set.** (The separate technical
  fixtures `BoomBox.glb` and `RiggedFigure.glb` under `../fixtures/` are a
  different provenance: CC0 and CC-BY-4.0 respectively — see their own
  `ATTRIBUTION.md`.)

## Toolchain and recipe hashes

`provenance.json` records the current values. Run from the cinematic package root
(`packages/typecrate/cinematic` in the monorepo); `Temp/t26/cache` may be a
symlink to an existing verified cache:

```bash
yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t26 --cache Temp/t26/cache
yarn vite-node tools/character-authoring/build.ts --promote --workspace Temp/t26 --cache Temp/t26/cache
```

- Recipe: `tools/character-authoring/recipe/character.recipe.json`
- Download lock: `tools/character-authoring/recipe/assets.download.lock.json`
- Armour module: `tools/character-authoring/armour.py`
- Blender 4.5.17 LTS, MPFB 2.0.18 (pinned by the download lock)

Raw `.blend` sources, the unarmoured debug base and all intermediate GLBs stay
in the git-ignored `Temp/` workspace. Only the four files above are published.

## Quality claim and limits

Delivered: a complete, self-consistent open-base cinematic female knight set —
adult female MPFB face/body, ivory knit blouse, navy knife-pleated skirt, dark
leather boots, long burgundy hair, and fitted satin-brushed steel plate with
gorget, cuirass, layered pauldrons, couters, vambraces, gauntlets, faulds,
tassets, poleyns and greaves — with structural proofs (shared inverse bind
matrices, identity root, exact component union, valid UV/tangent/PBR/alpha) and
Blender + production-wasm browser renders.

The breastplate uses the final T26 fit calibration: torso-level 18 mm bust
clearance with the bust sweep reduced to 0.15, so the cuirass reads as a fitted
plate instead of two moulded cups. This is a configuration change only; no
sculpt, rig or material redesign.

**Photorealism is not certified.** The stock MakeHuman face/body, flat skin
(no pore normal map), card-based hair shell, painted brows, approximated tucked
blouse, plate-scale surface wobble, flat tasset cards and a narrow front greave
seam remain visible art gaps. There is no animation, facial morph, LOD, KTX2,
cloth simulation or strand hair in this set. The dashboard does not yet report
measured vertex/triangle metrics for external GLBs, so these manifests carry
authored bounds and no fabricated renderer metrics.
