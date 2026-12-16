# Attribution and licences — `packages/typecrate/cinematic/tools/vehicle-authoring`

This file is the public attribution record for the two vehicles this pipeline authors. The promotion
bundle installs it next to the GLBs as `public/assets/vehicles/ATTRIBUTION.md`. The authoritative,
byte-pinned copies of every evidence document live in `Temp/t43/evidence/` and are re-hashed by
`scripts/07-verify.ts`; `public/assets/vehicles/provenance.json` carries the machine-readable hashes.

The authoring stages write only under `Temp/t43/`; the bundle stage writes under its own `Temp/`
workspace and performs no promotion. Installing the bundle is a separate, explicit step driven by
`promotion-plan.json`.

---

## 1. E30-style 1980s coupe (car)

**Output licence: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)** — the car is a
derivative of a CC BY 4.0 model and is distributed under the same licence.

### Credit (required by CC BY 4.0)

- **Title:** “[FREE] BMW M3 E30”
- **Author:** Martin Trafas, known on Sketchfab as **TinoD2**
  (<https://sketchfab.com/TinoD2>)
- **Source:** <https://sketchfab.com/3d-models/free-bmw-m3-e30-ac3c7013434e403e8faff87948caf422>
  (model uid `ac3c7013434e403e8faff87948caf422`)
- **Licence:** Creative Commons Attribution 4.0 International
  (<http://creativecommons.org/licenses/by/4.0/>)
- **Archive downloaded:** the author’s public Google Drive “additional files” link published in the
  model description (`1Q90hgp1deq4El61YaqiDfI7eSyEpCtjE`, `BMW E30_Final01.rar`)

Archived evidence, hashed and verified on every run:
`Temp/t43/evidence/sketchfab-e30.json` (machine-readable licence record),
`sketchfab-page.html`, `sketchfab-author.html`, `cc-by-4.0-deed.html`,
`cc-by-4.0-legalcode.txt`.

### Changes made (CC BY 4.0 requires this disclosure)

- Split the single source scene into two runtime components: `car-body.glb` and `car-wheel.glb`
  (the wheel is one asset referenced four times).
- Alloy wheels: the **whole centre cap** was replaced with a flat painted fill in the base colour
  **and in the normal map**. This removes the BMW roundel *and* the “BMW” lettering moulded into the
  cap — geometry that had been left embossed in the normal map until T51.
- The tyre is a **Firestone TZ700**. Its sidewall carried the **Firestone** wordmark, the Firestone
  shield, the `245/40 R17` size marking and a safety-warning paragraph. All of them are removed from
  **both** the base colour and the normal map: four measured bands are replaced with their own
  per-column median (base colour) / per-column median unit normal (normal map). The column median
  keeps the vertical sidewall ribbing and the broad curvature while deleting horizontal lettering.
  `scripts/07-verify.ts` decodes the source PNGs and the shipped PNGs and fails if a guarded band
  still carries lettering or is still the downscaled/flipped source. The shipped bands are
  near-constant rather than mathematically exact: one base-colour band edge (rows 1140–1620) retains
  0.0196 column spread and the matching normal band 0.0189, both below the 0.03 gate.
- Brand colour and lettering are removed; badge relief is not always deleted. The bonnet/boot
  **BMW roundel** geometry is retained but reassigned to the untextured **body paint** material, so
  its relief is a paint-coloured panel shape rather than a brand-coloured roundel (deleting it left a
  hole; the earlier blackout fill read as a black disc punched through the panel). The **M3** boot
  lettering geometry was deleted because repainting it still read “M3”.
- The **Brembo** decal planes were removed. The brake disc uses the CC0 ambientCG **MetalPlates013**
  material, and the caliper is a plain painted red material; the archive’s own brake textures were
  baked from the author’s separate Polestar 1 project and are not shipped.
- Textures were repacked (AO multiplied into base colour; occlusion/roughness/metallic packed into
  one ORM image) and downscaled: wheel maps are ≤1024², atlases are trimmed to the used area.
- Animation clips were authored (`spin`, `spin-reverse`, `drive-steer`, `drive-steer-reverse`,
  `steer`); the source had none.
- Geometry is otherwise unmodified except for the splits and the small ground-contact offset noted
  in `knowledge.md`.

### Trademark disclaimer

**BMW**, **M3**, **Brembo** and **Firestone** are trademarks of their respective owners. They
appear in this repository **only as nominative reference** to the car that was modelled and to the
parts whose marks were removed. The asset is published as an **“E30-style 1980s coupe”**; it is not
affiliated with, sponsored by, or endorsed by BMW AG, Brembo, or Firestone.

Brand colour and lettering are removed from the shipped base-colour textures and normal maps before
export: the BMW roundel colour/lettering, M3 and Brembo lettering, and the Firestone sidewall marks
are gone. The bonnet/boot roundel relief remains as **repainted body-paint geometry** — a physical
badge shape is retained, but it carries no brand colour or lettering and is not legible as a mark.
`scripts/07-verify.ts` fails the build if a guarded texture region is not blank, if a mark string
appears anywhere in a shipped GLB, if a guarded region still matches the source, or if the source
region did not actually contain a mark (an empty guard fails the gate).

---

## 2. T-34/85-inspired modular blockout-plus (tank)

**Output licence: [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)** — dedicated to the
public domain by the authors of this tooling. No attribution is required; the credits below are
provided anyway.

### Authorship

All tank geometry, materials and clips were authored procedurally by `blender/tank_build.py` in this
repository from published T-34/85 dimensions. No third-party mesh, texture, or scan data is
included. The CC0 **“t-34/85”** blockout by **Lotnik** on OpenGameArt
(<https://opengameart.org/content/t-3485>; the archive file is named `Rudy.blend`, which is the file
name, not the author) was consulted for proportions only.

Archived evidence: `Temp/t43/evidence/opengameart-t34-85-page.html` (records “Author: Lotnik”,
“License(s): CC0”, “File(s): Rudy.blend”), plus the CC0 1.0 deed and legal code
(`cc0-1.0-deed.html`, `cc0-1.0-legalcode.txt`).

### Authored dimensions (disclosed, not measured from a real tank)

| Quantity | Authored value |
|---|---|
| Hull length / half-width | 6.10 m / 1.12 m |
| Track width / wheel radius | 0.50 m / 0.415 m |
| Deck height / turret ring height | 1.45 m / 1.47 m |
| Turret roof (approx.) | 2.41 m |
| Aerial tip (rest pose) | 2.74 m |
| Gun length from trunnion | 4.90 m |
| Assembled rest envelope (W×H×L) | 3.04 × 2.74 × 9.02 m |
| Assembled envelope incl. full traverse (culling box) | 11.02 × 3.65 × 11.02 m |

The last row is the assembly’s declared **animation envelope**: the combined turret+gun asset’s local
AABB must cover the barrel at every yaw angle, so it is the ~11 m disc the traverse sweeps, not the
physical size of the vehicle. The rest envelope on the row above it is the physical size. Core derives
assembly bounds from the declared per-asset AABB, so both numbers are reported and gated.

For reference, a real T-34/85 is ≈6.10 m long on the hull, ≈3.00 m wide over the tracks, and
≈2.45 m to the turret roof. The authored vehicle is therefore dimensionally credible but **not an
exact replica**: the cast turret silhouette is simplified, the aerial adds height, and tracks are
static bands. The runtime name is deliberately **“T-34/85-inspired”**, not “T-34/85”.

### Materials from ambientCG (CC0)

- **Paint003** — <https://ambientcg.com/view?id=Paint003> (CC0, Lennart Demes)
- **MetalPlates013** — <https://ambientcg.com/view?id=MetalPlates013> (CC0, Lennart Demes)

Both material pages are archived under `Temp/t43/evidence/` and state the CC0 licence. Both are
downscaled/repacked before use (paint ≤1024², steel ≤512²). The car’s brake disc also uses
MetalPlates013.

---

## Runtime contract notes

- Both vehicles are metre-scale, **+Y up** glTF with front **+Z**; the assembled roots are grounded
  (`bounds.min.y = 0`).
- Descriptors are `cinematic.assembly/v1`; component manifests are `cinematic.asset/v1`. Animation
  is addressed by **clip index**, every group is `play: false`, and there is no `direction` field —
  reverse wheel motion is the authored `spin-reverse` clip.
- Clip maps: car wheel `0 spin, 1 spin-reverse, 2 drive-steer, 3 drive-steer-reverse, 4 steer`; tank
  running gear `0 spin, 1 spin-reverse`; **combined turret+gun `0 yaw, 1 pitch`**.
- The turret and gun are **one asset**. The gun mesh is a child of the yaw node inside
  `tank-turret.glb`, so a yawed turret carries its gun. The measured traverse is a **360.00°
  monotonic sweep over 193 exported keys** (the old “337.7° at 33 samples” figure was an artefact of
  the resampler crossing the quaternion hemisphere, not the clip). `07-verify.ts` also measures the
  carried subtree: it orbits the yaw axis by 360°, and the two radii are distinct — the **gun node
  origin (trunnion) sits 0.55 m** from the yaw axis, while the **carried gun vertices orbit with a
  0.51 m centroid radius**.
- Gun elevation is a **negative rotation about the component +X axis**: the barrel points +Z, and a
  positive +X rotation presses a +Z barrel down. Measured: the muzzle is highest at quaternion X
  −20° (implied +18.6° above horizontal) and lowest at +6° (implied −6.3°). The descriptor states
  this explicitly; `07-verify.ts` measures `rotationXAtSubtreePeak = −20°` and fails if the sign ever flips.
- A leaf can join exactly one animation group and a group selects one clip, so the single turret leaf
  scrubs **yaw** (clip 0) by default. Elevation is clip 1 in the same file; selecting it gives
  elevation with the turret parked. Simultaneous traverse *and* elevation is not representable on one
  leaf with this schema and is documented as a limitation rather than faked with a sibling gun.
- The shipped pitch evidence strip is rendered in the **canonical glTF rest basis**: frame 0 with the
  yaw NLA track muted evaluates to identity, the turret body stays unrotated in every pitch frame,
  and only the gun elevation channel moves.

## Texture VRAM (gross vs unique)

The eight GLBs are **80.33 MiB of texture VRAM gross** if every file uploads its own embedded images
— the honest worst case for a loader that caches by GLB URI. Several sets are byte-identical across
files: the car wheel and the four tank running-gear GLBs embed the same CC0 steel images, and the
tank hull and turret embed the same paint images. That duplication is **24.00 MiB**, so the
**unique content is 56.33 MiB** (80.33 − 24.00). `report/t43-summary.json` (`totals`) and the bundle
`provenance.json` record the per-image SHA-256 groups behind both numbers.

## Rendering and evidence limitations

- The wire-spoke rim is source geometry: at close range the thin spokes **alias and overlap**. This is
  a render sampling/geometry property, not a texture defect; the rim was not redesigned.
- Track bands are **static geometry**; glTF cannot scroll the track material without a skinned chain
  or hundreds of instanced links. Wheels, sprockets and idlers do spin.
- The tank’s declared assembly bounds are the **swept traverse envelope** (11.02 × 3.65 × 11.02 m),
  not the physical size (3.04 × 2.74 × 9.02 m). A consumer that frames or culls on the declared
  bounds must expect the larger box; both numbers are reported.
- The tank is an authored blockout-plus, not a scan or replica; dimensions are listed above.
- Car glass is alpha-blended rather than transmissive for runtime compatibility.
