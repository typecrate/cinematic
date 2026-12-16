# Cinematic animal roster — attribution and provenance

Five final animal GLBs and their `cinematic.asset/v1` / `cinematic.assembly/v1`
manifests live in this bundle. The GLBs are served from this directory; the
manifests are routed to the hidden library channel so component definitions do
not become catalog rows:

- hidden asset definitions: `assets/library/assets/<species>.json`
- user-facing assembly roots: `assets/assemblies/<species>.json`
- served GLBs: `public/assets/animals/<species>.glb`

`provenance.json` (next to this file) records the exact SHA-256 and byte count of
every bundled GLB, the recipe/lock hashes, per-species metrics and the licence
evidence captured during authoring.

| File | Species | Triangles | Joints | Clips | Default clip |
|---|---|---:|---:|---|---|
| `grizzly-bear.glb` | Grizzly Bear | 25,997 | 29 | 6 | Idle (0) |
| `bay-horse.glb` | Bay Horse | 27,997 | 32 | 6 | Idle (2) |
| `donkey.glb` | Donkey | 25,998 | 32 | 6 | Idle (2) |
| `herring-gull.glb` | Herring Gull | 21,997 | 52 | 6 | Idle (3) |
| `elk.glb` | Elk (Old Deer Male) | 4,924 | 31 | 5 | Idle (1) |

## Licences

### vinish.dev models — CC BY 4.0

Grizzly Bear, Bay Horse, Donkey and Herring Gull come from vinish.dev's free 3D
model library (`https://vinish.dev/free-3d-models/`) under the Creative Commons
Attribution 4.0 International licence
(`https://creativecommons.org/licenses/by/4.0/`).

Required credit lines:

- "Grizzly Bear" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Bay Horse" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Donkey" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0
- "Herring Gull" by vinish.dev (https://vinish.dev/free-3d-models/), CC BY 4.0

The CC BY 4.0 obligation is attribution plus a statement of modifications; it is
not share-alike. The modification statements below are part of that obligation.

### Old Deer Male (elk) — CC0 1.0

The elk source is “Old Deer Male” by **CDmir** on OpenGameArt
(`https://opengameart.org/content/old-deer-male`), dedicated to the public domain
under CC0 1.0 (`https://creativecommons.org/publicdomain/zero/1.0/`). CC0
requires no attribution; the credit is retained here as a courtesy and for
provenance completeness.

### Rejected option — 0 A.D. deer walk (CC BY-SA 3.0, NOT used)

A 0 A.D. `deer_walk_01.dae` clip was archived during authoring as an option and
deliberately NOT retargeted. The elk Walk is an original procedural FK gait on the
CC0 rig, so no CC BY-SA clip (and no share-alike obligation) entered these GLBs.

### Content policy

No NonCommercial, NoDerivatives or account-gated content is included. Every source
is a public download; the archived raw files stay in the T33 Temp archive and are
not redistributed.

## Modification statements

All species were converted with the T37 pipeline (`packages/typecrate/cinematic/tools/animal-authoring/`) and
Blender 4.5.9. Every exported clip was ground-clamped per frame and its
loop seams were closed; that alters the source curves, so the shipped clips are the
authored T37 result, not byte-identical source motion.

### Grizzly Bear (`grizzly-bear`)

- Decimated skinned meshes toward ~26,000 triangles while preserving UVs, weights and silhouette-relevant detail.
- Stripped clearcoat material extensions to plain metallic/roughness PBR and preserved alpha/double-sided policy.
- Re-exported all source clips with the original rig; clamped each clip to the ground per frame and closed loop seams.
- Re-embedded 512 px / 256 px textures (already within the 1K policy) and MikkTSpace tangents for normal maps.

### Bay Horse (`bay-horse`)

- Decimated skinned meshes toward ~28,000 triangles while preserving UVs, weights and silhouette-relevant detail.
- Stripped clearcoat material extensions to plain metallic/roughness PBR and preserved alpha/double-sided policy.
- Re-exported all source clips with the original rig; clamped each clip to the ground per frame and closed loop seams.
- Re-embedded 512 px / 256 px textures (already within the 1K policy) and MikkTSpace tangents for normal maps.

### Donkey (`donkey`)

- Decimated skinned meshes toward ~26,000 triangles while preserving UVs, weights and silhouette-relevant detail.
- Stripped clearcoat material extensions to plain metallic/roughness PBR and preserved alpha/double-sided policy.
- Re-exported all source clips with the original rig; clamped each clip to the ground per frame and closed loop seams.
- Re-embedded 512 px / 256 px textures (already within the 1K policy) and MikkTSpace tangents for normal maps.

### Herring Gull (`herring-gull`)

- Decimated skinned meshes toward ~22,000 triangles while preserving UVs, weights and silhouette-relevant detail.
- Stripped clearcoat material extensions to plain metallic/roughness PBR and preserved alpha/double-sided policy.
- Re-exported all source clips with the original rig; clamped each clip to the ground per frame and closed loop seams.
- Re-embedded 512 px / 256 px textures (already within the 1K policy) and MikkTSpace tangents for normal maps.

### Elk (Old Deer Male) (`elk`)

- Loaded CC0 Blender 2.76 source in Blender 4.5.9 and rebuilt legacy materials as glTF PBR (baseColor + normal maps).
- Baked IK-constrained actions to FK bone animation and removed IK constraints for clean glTF export.
- Authored an original in-place Walk clip (procedural FK gait, 32 frames @ 24 fps); no 0 A.D. CC BY-SA clip was used.
- Normalised scale to metres, grounded feet at Y=0 and oriented the model to +Z forward.
- Clamped every clip to the ground per frame and closed loop seams on the exported curves.
- Downscaled the 1024 source maps to 512 for the 4.9k-tri asset and excluded the authoring camera, lights and ground plane.
- Walk provenance: The CC0 rig has IK constraints and no walk action; a procedural FK walk is authored so the export stays CC0. The 0 A.D. deer_walk DAE retarget was not used, so no CC BY-SA clip obligation applies.

## Sources and hashes

| Species | Source | Author | Licence | Bytes | SHA-256 |
|---|---|---|---|---:|---|
| grizzly-bear | https://vinish-models.pages.dev/bears/grizzly-bear.glb | vinish.dev | CC BY 4.0 | 2622632 | `8dd80eabb177228760d63f8abf0f2b71064d0fa252e980f3dbeb37f339663538` |
| bay-horse | https://vinish-models.pages.dev/horses/bay-horse.glb | vinish.dev | CC BY 4.0 | 4588476 | `85615b21bd84c26502be1f3350a0e5026d114851a7b16065bb37be489651b54f` |
| donkey | https://vinish-models.pages.dev/farm-animals/donkey.glb | vinish.dev | CC BY 4.0 | 3346264 | `ef527108c7b98ff8238e7f6de531dbd7e6c1e1bbd2e6ddac56cc7fff17b65f35` |
| herring-gull | https://vinish-models.pages.dev/birds/herring-gull.glb | vinish.dev | CC BY 4.0 | 2307976 | `50fea90d19b8827f9c19b04b10c58805327aee7de324a5ca37a290464e275294` |
| elk | https://opengameart.org/content/old-deer-male | CDmir | CC0 1.0 | 7710492 | `729f47b10f29e13d128aa2e0a2a5ba47be40cb6593e1e86ac31e236e93bef003` |

Bundled GLBs:

| File | Bytes | SHA-256 |
|---|---:|---|
| `grizzly-bear.glb` | 2142960 | `83be732e638834df96d5674b1642b69bc40f1c84e4494a6ccad831d3049c8392` |
| `bay-horse.glb` | 2864912 | `109700dc5b3b536768a58d714fff769ee482c493c265f158adbca0d82b69b718` |
| `donkey.glb` | 2424012 | `b3015ac8cde67e2b4a3c4d3e0d29bb7f45effe05ce4611c8e3522a9ad09a339c` |
| `herring-gull.glb` | 2006100 | `6a8caed1ae8ea1d0ec1e890ec0e32bc27a990fd35a0d7b44dc98d4550c0c5577` |
| `elk.glb` | 2292228 | `32af8f28121f27834c6774c4fe7316740bafa91944c9862b14403c8dc40d0d1a` |

## Licence evidence

The T37 authoring run archived the licence pages/legal codes below and the tracked
lock records their hashes. Those captures remain in the Temp authoring workspace;
the machine-readable records (path, bytes, sha256) travel in `provenance.json`.

- vinish-license-excerpt: `Temp/t37/provenance/vinish-license-excerpt.txt` (3358 bytes, SHA-256 `cd967cb77ac00e32ea516c7e57d015b08eebe79a0e4768c0b3745c42615dae08`) — vinish.dev licence/credit excerpt extracted from the archived model-library page
- vinish-license-page: `Temp/t37/provenance/vinish-root.html` (567927 bytes, SHA-256 `99fce20bd598dd6c731962d04d16b8613bb134546e1ae1df91caea21d6a484be`) — vinish.dev model library page incl. CC BY 4.0 licence text and credit format
- cc-by-4.0: `Temp/t37/provenance/cc-by-4.0-legalcode.txt` (18657 bytes, SHA-256 `9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411`) — Creative Commons Attribution 4.0 legal code
- oga-old-deer-male: `Temp/t37/provenance/oga-old-deer-male.html` (43514 bytes, SHA-256 `2d000d211986287200d325087161a1d638060f8ac7d2459d7dbaae4da21fe95e`) — OpenGameArt Old Deer Male page: author CDmir, CC0, file deer1.blend
- oga-old-deer-male-excerpt: `Temp/t37/provenance/oga-old-deer-male-license-excerpt.txt` (463 bytes, SHA-256 `0c21bcfd6269bb9accdc264509909bab28b33db41022394254ecdbb3cb4c94a3`) — Old Deer Male author/licence/file excerpt from the archived OGA page
- cc0-1.0: `Temp/t37/provenance/cc0-1.0-legalcode.txt` (7048 bytes, SHA-256 `a2010f343487d3f7618affe54f789f5487602331c0a8d03f49e9a7c547cf0499`) — Creative Commons CC0 1.0 legal code
- cc-by-sa-3.0: `Temp/t37/provenance/cc-by-sa-3.0-legalcode.txt` (22240 bytes, SHA-256 `3f941b3b89cf7b8370ceb83cc76d2120d471b58735d8ca60238a751a48d7f72f`) — CC BY-SA 3.0 legal code (0 A.D. option, archived; not used)

## Toolchain and recipe hashes

- Recipe: `packages/typecrate/cinematic/tools/animal-authoring/recipe/animals.recipe.json` (10894 bytes, SHA-256 `da0d4d7618cfd900224bd2b9d710d72d76f8c21ece8a62e98d430b2be35001df`)
- Lock: `packages/typecrate/cinematic/tools/animal-authoring/recipe/animals.lock.json` (13782 bytes, SHA-256 `f0f7722fb512e24dc791af28734725b529bc75a8d7a1a86c6ffb6aed8674a6b6`)
- Blender: 4.5.9 (`https://download.blender.org/release/Blender4.5/blender-4.5.9-linux-x64.tar.xz`, SHA-256 `dcdc3eca6c9825bb35a8033b689c053f3cb5a9b0cd2a61b2eac2a49436b4ad3d`; not redistributed)
- Bundle command: `yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --bundle --workspace Temp/t61`

## Quality claim and limits

Roster: T37. This bundle is game-grade, not a scan/photoreal claim.
- Game-grade semi-realistic assets, decimated and animation-corrected for real-time wasm/WebGL2; no scan/photoreal claim is made.
- Decimation and per-frame ground clamping alter the source animation curves; the exported clips are the authored T37 result, not byte-identical source motion.
- The elk keeps its original low-poly density (4,924 tris) and 512 px maps; its Walk is an original procedural FK gait, not motion capture.
- Herring-gull Fly/Glide are airborne clips: Glide legitimately never touches the ground, and Fly dips ~2 cm below the plane at one frame (source motion, preserved).
- The dashboard register/load path is owned by the runtime track; this bundle only supplies files and core-validated manifests.

