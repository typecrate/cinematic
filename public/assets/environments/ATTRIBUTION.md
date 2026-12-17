# Cinematic environment scenes — attribution and provenance

Three installable environment assemblies and their 34 `cinematic.asset/v1`
component definitions live in this bundle. The GLBs are served from this
directory; the component definitions are routed to the hidden library channel so
they do not become catalog rows:

- hidden component definitions: `assets/library/assets/<component>.json`
- user-facing scene roots: `assets/assemblies/<scene>.json`
- served GLBs (terrain included): `public/assets/environments/<component>.glb`

`provenance.json` (next to this file) records the exact SHA-256 and byte count of
every bundled GLB and manifest, the terrain band/seam metrics, render evidence,
the full source lock (163 files) and the licence evidence captured during
authoring.

## Scenes

| Scene | Assembly | Leaves | Terrain tris | Prop placed tris | GLB files | GLB bytes | Shipped VRAM |
|---|---|---:|---:|---:|---:|---:|---:|
| Shore — Pfeiffer Beach cliff-backed cove (`shore-pfeiffer`) | `cinematic.environment.shore-pfeiffer` | 112 | 355,252 | 648,181 | 11 | 49,913,724 | 141.33 MiB |
| Forest — Sol Duc conifer slope (`forest-solduc`) | `cinematic.environment.forest-solduc` | 189 | 133,120 | 772,030 | 14 | 45,899,740 | 194.67 MiB |
| Landscape — Dolomites alpine basin (`landscape-trecime`) | `cinematic.environment.landscape-trecime` | 146 | 528,384 | 460,102 | 9 | 55,921,344 | 146.67 MiB |

Component GLBs:

| Component | Kind | Bytes | Triangles | SHA-256 |
|---|---|---:|---:|---|
| `shore-pfeiffer-terrain.glb` | terrain | 18,058,432 | 355,252 | `4743d1470a6fc46543b265ad762834054cd0a1d2edd65a8628e3708a9f3c6073` |
| `shore-rock-shelf.glb` | hero | 8,456,112 | 160,000 | `91e379e55f1b0bc77ebfb71e3a85ddf1f09d37dba3aa479fa4fb518e22304cd8` |
| `shore-rock-cluster.glb` | prop | 5,302,884 | 59,999 | `2961dfeaf2ca894b68f76f923306e7effd3f3410a6083c9667e96f77f235b58c` |
| `shore-rock-run.glb` | hero | 5,963,316 | 90,000 | `c8d30939b26125816144cba069693b55e391de18fb009c29e35fa67dc64c7a57` |
| `shore-pebble-cluster.glb` | prop | 4,746,140 | 60,000 | `f67aea9617cda312490c7b029b821fd6b40e4094024b7072dfcc904e8ad991b6` |
| `shore-pebbles-scatter.glb` | vegetation | 144,768 | 900 | `647081952fbbc99b35fe1e9e925a9baeb22c3ac10d63dd89a95314fff2b76e0d` |
| `shore-driftwood.glb` | prop | 555,072 | 13,999 | `b9d85fb2bded6bf9d2fb4c018b0e541d5662d5a86e9aee3475af0a1b5cb40ee4` |
| `shore-pier-deck.glb` | prop | 5,673,028 | 10,999 | `5f39357d1a25e464fc0b5d325ce879a7faa5bdd5efdebbae63d2aae13abf3354` |
| `shore-dune-grass.glb` | vegetation | 299,076 | 290 | `c41b3a2fcb8c1a669b1d91b1bbf7f722e7e6caec7b5ecfcc86720b0b8483704a` |
| `shore-fern.glb` | vegetation | 300,936 | 784 | `f27c51610982f352f950467c14050d108fb87b96a554dfbde095078d188c6e4c` |
| `shore-shrub.glb` | vegetation | 413,960 | 420 | `6a6601a629a1e65440e580b773bfe2e394a95dd7153aab9e2fccacbfef2b2028` |
| `forest-solduc-terrain.glb` | terrain | 9,574,172 | 133,120 | `3f6b66fa2a07439a934bb724a7a259e5d9d9be1fcc300e78c8527e304d98f8a0` |
| `forest-fir-hero.glb` | hero | 10,861,316 | 110,720 | `89df168ce281cc64241551500719f30ea80048bd97185f545fbc00cd61928339` |
| `forest-pine-hero.glb` | hero | 10,509,460 | 112,722 | `813a59117a0c103b04a429a56f710b04e0fdf134cbae2a2837e970596c2a6d03` |
| `forest-fir-card.glb` | vegetation | 614,884 | 1,772 | `647d94b1f95b58839e79b15171359194d224ab5dc33b2a2bfed2d98ee9b86b4c` |
| `forest-pine-card.glb` | vegetation | 555,148 | 1,778 | `10da76df779b8e601f1846201aee13dc8eb87b68bdb1570694b828fbfcae69d8` |
| `forest-sapling.glb` | prop | 2,162,160 | 12,000 | `4208dd467cd97346e781b8c41dcba58004152c320cad3c2d9449ded16101d9c6` |
| `forest-moss-rock.glb` | prop | 925,312 | 15,000 | `bb8fbd3404659955ce7d84ae53a559bd4cf7652ada5ffd673d69cd92f487846c` |
| `forest-moss-rock-scatter.glb` | vegetation | 99,528 | 700 | `77b7d67e6681495c7fb20924c148f48854608519201b6bf8e89dde95126cb114` |
| `forest-stump.glb` | prop | 3,278,132 | 8,000 | `b4601a12a08eebf468e20efb9ecc0596f81e5f7f1a4375aefb3e1c0974c1e3df` |
| `forest-log.glb` | prop | 2,847,924 | 10,000 | `e0605da82f03bbb5bffa518726b072346651e3329c215d6a83b8ba3ed01350fb` |
| `forest-roots.glb` | prop | 3,457,732 | 11,998 | `ff7cf9596f7df3ad837402032d7fdfb1973fbda9a960deabaeeada16841cd907` |
| `forest-fern.glb` | vegetation | 300,936 | 784 | `663784f057819d3c9b53787143d408e024f4486d686a1315c5b5d82dc28ea12f` |
| `forest-grass.glb` | vegetation | 299,072 | 290 | `55bbb899b571ecab23cc26a3cb605eb22138edf9396d87869bc0779b31cd62ac` |
| `forest-shrub.glb` | vegetation | 413,964 | 420 | `c9ef1cd86bad3cd80729e1e12e987c32f0fdd057064a53bf53b76a880597c923` |
| `landscape-trecime-terrain.glb` | terrain | 21,408,752 | 528,384 | `69fd024b19357a7b3585cac7dbdbe74f8410b1f82bc74d9fa87dce31ad2a5e7d` |
| `landscape-rock-face-a.glb` | prop | 738,632 | 20,000 | `fdd46208bd24a9448eb26481a7faf2180fd2e140168cce1819849cc506daacc4` |
| `landscape-rock-face-b.glb` | prop | 1,046,256 | 29,000 | `df380c4e4871b1270d1d06d6172eb1a7f8470848632fe6573ed66e992e78195e` |
| `landscape-boulder.glb` | hero | 5,744,580 | 26,613 | `8639dfd5b72d716b28cfac11b852f185656a7268c486f5f01170deba206aec18` |
| `landscape-scree-boulder.glb` | vegetation | 3,005,256 | 26,613 | `033d81e09b2af3656849e08ab39fe4b34ff8974b424c09db293dea12bfc8413c` |
| `landscape-tree-a.glb` | hero | 13,616,812 | 42,886 | `9c1922b7f4ba117ce22400a13a996a3378b3a2a33a32ba21a5d8b28a5ed03798` |
| `landscape-tree-b.glb` | hero | 9,649,676 | 16,000 | `b7008ec4902792548c47f7f42d66bb7c0f7a3a68fb1efc1ddb36bf000d6e1041` |
| `landscape-grass.glb` | vegetation | 299,072 | 290 | `eda3439a3f0ce249bb9dc050f5cf827d42ea97e415f5759f183ba53ca72a2980` |
| `landscape-shrub.glb` | vegetation | 412,308 | 400 | `ad71530213e57f98458a211f91fe02333b83dbbdcff49f3ace151b86fa8cdf7a` |

Evidence stills (not bundled; SHA-256 and bytes recorded for promotion checks):

| Scene | File | Bytes | SHA-256 |
|---|---|---:|---|
| shore-pfeiffer | `shore-pfeiffer-eye-level.png` | 997,914 | `f656b754be85cbe5ffcc47a28891864e3c512e3cb6a68b29f1a9e64d60f03823` |
| shore-pfeiffer | `shore-pfeiffer-near.png` | 922,240 | `fe0888a3d68ff13a0bbdc38172b798ab233d70d907b428a34de3c8f44cae841a` |
| shore-pfeiffer | `shore-pfeiffer-mid.png` | 840,036 | `f8a57c6d8dd6627d47c0a94648d93cad575cc88d8b861cb2f097f25498488c9d` |
| shore-pfeiffer | `shore-pfeiffer-far.png` | 846,205 | `6417cb37abe32686d9bd9e67d55fe9cbf3280b6b41e6a268e4e3f2339614af94` |
| forest-solduc | `forest-solduc-eye-level.png` | 1,169,896 | `91ad0bb65cf3e8912c047443675ac8791c08902debfe8b2da9898ad38a4f0f66` |
| forest-solduc | `forest-solduc-near.png` | 1,166,491 | `9740f7730ee12b725c62190bcf0b21bdb9d5c65bbb27d38bf92f492016ad127b` |
| forest-solduc | `forest-solduc-mid.png` | 1,147,236 | `4550df086c9cf6375e96ed24a5f5e121a16b403e6d937f08e4a169900d925d66` |
| forest-solduc | `forest-solduc-far.png` | 1,154,599 | `d4da568add87441a48c3b9fe31029b47a825c0e5abfc5531c53a0bbfdc9aa3f0` |
| landscape-trecime | `landscape-trecime-eye-level.png` | 911,817 | `bbed3c44fa3ff2afed83009b9a83bc8be3dedff9b2ea518c0ccd896d3ef700ec` |
| landscape-trecime | `landscape-trecime-near.png` | 1,081,463 | `a530e205d9536cc923a3e4b88ed961019dfb214bbdf5d28bce5ab9f5cc571af7` |
| landscape-trecime | `landscape-trecime-mid.png` | 1,072,738 | `5a45e4965fa2074c7277ee0370af99d00fe816c7b7e4d51abfce2545d3a66ed3` |
| landscape-trecime | `landscape-trecime-far.png` | 1,001,052 | `ff07c848e6fb45f17e6f8f11ba2c0ff8f397b218121cb2fa2cfbea525748c18e` |

## Licences

### Poly Haven models, texture sets and HDRIs — CC0 1.0

All scanned models, terrain texture sets and evidence-render HDRIs are from Poly
Haven (`https://polyhaven.com/`) under CC0 1.0
(`https://creativecommons.org/publicdomain/zero/1.0/`). CC0 requires no
attribution; the credits below are retained for provenance completeness.

| Source | Kind | Author | Page | Files | Bytes | Licence |
|---|---|---|---|---:|---:|---|
| `boulder_01` | model | Rico Cilliers | https://polyhaven.com/a/boulder_01 | 5 | 5,771,986 | CC0 1.0 |
| `coast_land_rocks_02` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/coast_land_rocks_02 | 5 | 39,612,026 | CC0 1.0 |
| `coast_rocks_01` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/coast_rocks_01 | 5 | 21,684,204 | CC0 1.0 |
| `coast_rocks_05` | model | Rob Tuytel | https://polyhaven.com/a/coast_rocks_05 | 5 | 25,281,108 | CC0 1.0 |
| `dead_tree_trunk` | model | Rob Tuytel | https://polyhaven.com/a/dead_tree_trunk | 5 | 4,787,539 | CC0 1.0 |
| `fern_02` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/fern_02 | 5 | 1,146,361 | CC0 1.0 |
| `fir_tree_01` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/fir_tree_01 | 14 | 487,358,833 | CC0 1.0 |
| `grass_medium_01` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/grass_medium_01 | 5 | 3,065,099 | CC0 1.0 |
| `island_tree_02` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/island_tree_02 | 11 | 46,172,406 | CC0 1.0 |
| `modular_wooden_pier` | model | Rico Cilliers | https://polyhaven.com/a/modular_wooden_pier | 8 | 7,841,928 | CC0 1.0 |
| `pine_roots` | model | Rob Tuytel | https://polyhaven.com/a/pine_roots | 8 | 9,702,901 | CC0 1.0 |
| `pine_sapling_small` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/pine_sapling_small | 8 | 21,891,339 | CC0 1.0 |
| `pine_tree_01` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/pine_tree_01 | 14 | 958,118,530 | CC0 1.0 |
| `rock_face_01` | model | Dario Barresi | https://polyhaven.com/a/rock_face_01 | 5 | 3,049,988 | CC0 1.0 |
| `rock_face_02` | model | Dario Barresi, Rico Cilliers | https://polyhaven.com/a/rock_face_02 | 5 | 3,528,386 | CC0 1.0 |
| `rock_moss_set_01` | model | Kless Gyzen | https://polyhaven.com/a/rock_moss_set_01 | 5 | 1,937,065 | CC0 1.0 |
| `rock_moss_set_02` | model | Kless Gyzen | https://polyhaven.com/a/rock_moss_set_02 | 5 | 1,942,240 | CC0 1.0 |
| `sand_rocks_small_01` | model | Rob Tuytel, Rico Cilliers | https://polyhaven.com/a/sand_rocks_small_01 | 5 | 23,811,283 | CC0 1.0 |
| `shrub_01` | model | Rico Cilliers | https://polyhaven.com/a/shrub_01 | 5 | 6,877,527 | CC0 1.0 |
| `tree_small_02` | model | Rico Cilliers | https://polyhaven.com/a/tree_small_02 | 11 | 100,974,143 | CC0 1.0 |
| `tree_stump_01` | model | Rob Tuytel | https://polyhaven.com/a/tree_stump_01 | 5 | 3,939,674 | CC0 1.0 |
| `aerial_grass_rock` | texture set | Poly Haven | https://polyhaven.com/a/aerial_grass_rock | 2 | 883,484 | CC0 1.0 |
| `coast_sand_01` | texture set | Poly Haven | https://polyhaven.com/a/coast_sand_01 | 3 | 2,769,861 | CC0 1.0 |
| `forrest_ground_01` | texture set | Poly Haven | https://polyhaven.com/a/forrest_ground_01 | 3 | 2,559,443 | CC0 1.0 |
| `marble_cliff_01` | texture set | Poly Haven | https://polyhaven.com/a/marble_cliff_01 | 3 | 2,481,602 | CC0 1.0 |
| `marble_cliff_03` | texture set | Poly Haven | https://polyhaven.com/a/marble_cliff_03 | 2 | 1,545,937 | CC0 1.0 |
| `forest_slope` | HDRI | Poly Haven | https://polyhaven.com/a/forest_slope | 1 | 29,764,886 | CC0 1.0 |
| `kloofendal_43d_clear_puresky` | HDRI | Poly Haven | https://polyhaven.com/a/kloofendal_43d_clear_puresky | 1 | 18,429,221 | CC0 1.0 |
| `secluded_beach` | HDRI | Poly Haven | https://polyhaven.com/a/secluded_beach | 1 | 25,375,378 | CC0 1.0 |

### Terrain DEM — CC BY 4.0

Terrain macro shape comes from the AWS Open Data terrain-tiles bucket
(`https://registry.opendata.aws/terrain-tiles/`, Tilezen/Mapzen Terrarium
encoding), which aggregates NASA SRTM (public domain), USGS/GMTED and ETOPO1.
The tiles are CC-BY-4.0 (`https://creativecommons.org/licenses/by/4.0/`).

Required attribution: “Terrain: AWS Open Data terrain-tiles (Tilezen/Mapzen;
SRTM NASA, USGS/GMTED, ETOPO1), licensed CC-BY-4.0, modified by bilinear
resampling to the scene grid, datum shift to scene y = 0, and documented
procedural micro-relief.”

The bundle ships derived geometry, not the DEM tiles. The pinned tile list
(7 tiles, SHA-256 each) is in `provenance.json`; the tile lock
itself is `Temp/t69/workspace/reports/dem-tiles.lock.json` (3042 bytes, SHA-256 `7d7f83bef648d60472957f10535616d23fb865ec5c6c76936775cb2e6530dbe2`).

### Blender — GPL-3.0-or-later tooling, not redistributed

Blender Blender 4.5.17 LTS (hash 2f5ec98689b8 built 2026-11-24 01:31:29) (SHA-256 `ea081285213e5e608131885fb35d2c5dbf986e7b1ed51c463f466639045a1355`) was used only as build tooling. The binary is not part of this bundle.

### Content policy

No NonCommercial, NoDerivatives or account-gated content is included. Every source
is a public, no-login download pinned in the lock file; the raw source files
stay in the Temp authoring workspace and are not redistributed. In particular, the
three scene-specific environment evidence HDRIs listed above are not redistributed
with this bundle; the separate global runtime Studio Small 08 IBL source and its
derived KTX2 cubemaps are redistributed under `public/assets/ibl/` (see that
directory's `ATTRIBUTION.md`).

## Modification statements

Every component GLB is the T69 authored result (T57c recipes, rebuilt terrain), not byte-identical source
geometry:

- Poly Haven model scans were decimated to per-tier triangle budgets, their images downscaled to 512/1024 px tiers, normal maps dropped below 1024 px, and foliage converted to alpha-MASK materials. Four near conifers were rebuilt as baked canopy cards (the source needle subset is baked to an alpha atlas and applied to crossed quads); the surrounding trunks/branches are scanned geometry.
- Terrain is generated from the DEM (bilinear resampling, datum shift) plus disclosed procedural micro-relief; it uses per-band Poly Haven texture sets, charted planar UVs (one fixed basis per flat/steep-sector chart with vertices split at chart boundaries), upward-only band fringes with a coherent dither, a COLOR_0 macro-variation tint and a border skirt. The shore additionally uses an authored water-domain cut, a dry-beach lift and a dropped edge; no water surface geometry ships.
- All placements are authored against the sampled source-workspace heightmap; waterline props use absolute Y. The assembly root and the terrain component are identity transforms; prop transforms are scene-frame translations/yaw/scale.
- The evidence stills are lit by the CC0 HDRI recorded per scene; the runtime uses the authored SH/sun values plus one global prefiltered Studio Small 08 IBL pair under `public/assets/ibl/` (not these scene-specific HDRIs), with the analytic gradient as fallback. The shore stills contain a Blender-only preview water plane that is not shipped geometry.

Per-scene authored composition:

### Shore — Pfeiffer Beach cliff-backed cove (`shore-pfeiffer`)

- Anchor: Pfeiffer Beach, Big Sur, California, USA (36.2351, -121.8148). Sand beach backed by a steep cliff wall with rock shelves offshore; the Poly Haven "Smugglers Cove" scans were captured on this coastline, so DEM relief and scanned hero geometry describe the same geology.
- The water surface, foam and wave motion are runtime work; the evidence renders add a Blender-only preview plane (marked previewWater in render.json and excluded from promotion evidence). It is not shipped geometry.
- Props are authored against the measured waterline (scene y = 0): shelf crown +0.4 m, rock clusters at -0.3, pier deck +0.8 m with post tips at -3.0, driftwood on the dry sand.
- The escarpment is the grey DEM limestone band; the scanned coastal_cliff_01 wall is not shipped because a 92 x 10 m Y-up scan cannot be re-oriented as the DEM wall without geometry authoring.
- T57c terrain: sand band [-3, 3] with an upward-only 1.2 m fringe, slope override floored at 3 m, charted planar UVs with a zero-face non-skirt seam gate (T69). The beach gate requires zero rock faces below 2.9 m and zero flat rock faces in the sand band.

### Forest — Sol Duc conifer slope (`forest-solduc`)

- Anchor: Sol Duc valley, Olympic National Park, Washington, USA (47.947, -123.862). Temperate rainforest conifer slope with ~55 m of relief across 110 m; the Poly Haven "Pine Forest" collection (fir, pine, stump, dead trunk, fern) is authored for this biome.
- Canopy cards are baked from the source needle geometry: albedo+alpha render of the twig subset through an orthographic camera, applied to crossed quads with alphaMode MASK.
- Four hero conifers keep the full 110–113 k scanned woody subset plus cards (150–200 k of real needle geometry is not available: the source woody subset is smaller and collapse deletes the needles).
- Water, wind and understory animation remain runtime work; the GLBs are static.
- T57c: the rock band is slope-assigned (grey marble_cliff_01 on faces steeper than 26°), so there is no 40 m elevation seam; the runtime sun is within the 5° gate (azimuth/elevation errors are recorded per scene).

### Landscape — Dolomites alpine basin (`landscape-trecime`)

- Anchor: Approach to Tre Cime di Lavaredo, Dolomites, Italy (46.6205, 12.3055). Limestone basin beneath a real ridge; the Poly Haven "Verdant Trail" rock faces and boulders are alpine limestone, so hero geometry and DEM relief describe the same geology.
- The 480 m extent is kept because the DEM massif (470 m of relief on the south half) only reads as a mountain at this scale; the props that matter sit within 120 m of the eye camera and are scaled for that distance.
- The broken one-sided `mountainside` scan is no longer shipped: from the basin it presents its hollow back as a dark hole (T52 eye-level). The outcrop is represented by the rock faces and boulders.
- Snow, waterfalls and atmospheric effects are runtime/shader work and out of scope.
- T57c: the grass/limestone boundary is an upward-only 6 m fringe with a 6 m coherent dither (no limestone below 120 m, grass fringes above it inside the 12 m blend), the terrain uses charted planar UVs with per-chart vertex splits (T69), and the runtime sun is within the 5° gate (full azimuth/elevation errors are recorded).

## Runtime VRAM / load policy

- One environment assembly is loaded at a time; each component GLB is a separate URI and is uploaded once. Scatter instances reuse the loaded GLB (no per-instance texture or geometry upload).
- Per-scene texture VRAM is gated at 256 MiB; measured shipped totals: shore-pfeiffer 141.33 MiB, forest-solduc 194.67 MiB, landscape-trecime 146.67 MiB.
- Cross-GLB duplicate images are counted and gated per scene (the forest declares 3 duplicates / 12.00 MiB; the other scenes declare zero).
- Proposed combined promotion envelope: environment ≤ 256 MiB + loaded characters ≤ 128 MiB + vehicles ≤ 64 MiB + animals ≤ 64 MiB ≤ 512 MiB total. The character/vehicle/animal numbers are owned by their tracks; only the environment side is measured here.

## Quality claim and remaining limitations

- Game-grade environment assets from CC0 scans/DEMs; no scan/photoreal or surveyed-accuracy claim is made.
- Lighting is the authored sun/SH values plus one global prefiltered Studio Small 08 IBL pair (`public/assets/ibl/`, analytic gradient fallback); the scene-specific CC0 HDRIs are evidence-render references only and are not redistributed, and no per-scene IBL textures ship. Evidence stills use the recorded CC0 HDRIs. The runtime sun is inside the 5° gate; full authored-minus-measured azimuth/elevation errors:
  - shore-pfeiffer: 3.89° azimuth / 0.06° elevation.
  - forest-solduc: -0.04° azimuth / 0.05° elevation.
  - landscape-trecime: 0.04° azimuth / -0.02° elevation.
- Terrain UV seam gate: max UV edge / (max world edge / tiling) must be ≤ 10 in every non-skirt band (zero violating faces). Per-scene measured non-skirt/skirt violations: shore-pfeiffer 0/0, forest-solduc 0/0, landscape-trecime 0/0.
- No LOD chains, colliders, runtime water surface or destruction; the shore preview water is Blender-only and excluded from promotion evidence.
- Card canopies replace needle geometry on the four hero conifers and the background card trees; this is a real-time representation, not the scanned needle mesh.
- Declared asset bounds are the inspector’s sampled world AABBs (flat axes padded by 1 mm). They are framing/pivot contracts, not collision hulls.
- DEM posts are ~5 m (zoom 15); detail below that is procedural and disclosed per scene. The shore is a 5 m DEM beach with an authored waterline.
- Visual inspection is quantitative only: terrain band/seam/UV gates, GLB metrics and render metadata were verified, but the stills were not eye-reviewed in the T69 run.
- The evidence stills (12 PNGs) are not part of this bundle; they live in the authoring workspace and each SHA-256/byte count is recorded in `provenance.json` and the plan render evidence.

## Verification

- Source workspace: `Temp/t69/workspace` (read-only input; the pinned lock pins every source file).
- Download lock: `packages/typecrate/cinematic/tools/environment-authoring/recipe/environment.download.lock.json` (132981 bytes, SHA-256 `eb8379dc16f1c6f3d95a01020e33a1ac0d651de22cae2ab64e40ad6183671933`; 163 artifacts). The lock is pinned in this checkout; `packages/typecrate/cinematic/tools/environment-authoring/` is currently untracked and will be tracked when the tool tree is promoted.
- Sources manifest: `Temp/t69/workspace/reports/sources.json` (105985 bytes, SHA-256 `ee70ae0dedfba58aa755a5a0f9afd654c1642810fed2db2a1c2315df56e42733`).
- Validation evidence: `Temp/t69/workspace/reports/environment-summary.json` plus `Temp/t69/workspace/reports/validation.json`.
- cinematic-core validator: `SCHEMA CHECK OK assets=34 assemblies=3 uris=34` — 34 assets, 3 assemblies, 34 URIs; every assembly resolved (447 leaves total). Report: `Temp/t69/reports/core-validation.txt`.
- Bundle command: `yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle --workspace Temp/t69 --source-workspace Temp/t69/workspace`.

