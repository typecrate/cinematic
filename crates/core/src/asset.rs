// External-asset manifests (`cinematic.asset/v1`).
//
// SCOPE — renderer-neutral by construction:
//   * This module only *describes* a GLB source and its scene composition. It
//     never fetches the URI, never parses bytes, never decodes images, and links
//     no Bevy/glTF crate. Actual loading belongs to the renderer adapter
//     (crates/bevy), which will report readiness back through EngineState.
//   * `parse_asset_json` validates the authored document; `generate_asset_model`
//     converts it into the same `GeneratedModel` record procedural models
//     produce, so selection/possession/cutscene/camera code is shared unchanged.
//
// WHY A SEPARATE FORMAT: `cinematic.model/v1` (schema.rs) promises non-empty
// generated parts plus bounds derived from those parts (`generate.rs`). A GLB has
// no core-generated geometry and its bounds are *declared*, not derivable without
// a parser. Relaxing the model format to accept empty procedural models would
// weaken those invariants for every existing asset, so external content gets a
// separate discriminator with its own validation.
//
// PLACEMENT / PIVOT SEMANTICS (matches procedural models):
//   scene_bounds = AABB(root_transform * 8 declared local-AABB corners)
//   pivot        = scene_bounds.center()
// The pivot is what `EngineState::render_pose` rotates around for runtime heading
// and what cutscene track offsets are relative to, exactly like a generated model
// whose root transform was baked into its vertices. The renderer must therefore
// nest the GLB under a root whose transform is `root` (mirrored in
// `AssetDescriptor::root`) and then apply `render_pose` on top; core never edits
// GLB meshes.
//
// URI POLICY (this iteration): a same-origin, document-base-relative path ending
// in lowercase `.glb`. Absolute `http(s)://`, protocol-relative `//host`, `data:`,
// `javascript:`, other schemes, a leading `/`, `%`-encoding and `.`/`..` path
// segments are all rejected. A leading `/` is *not* allowed because the dashboard
// is built with Vite `base: './'` and served from project sub-paths: only
// base-relative URIs resolve correctly there. No network access exists in core,
// so this is a pure string rule that a future adapter can resolve safely.
//
// STATUS: registration is synchronous and starts `pending`. Readiness
// (`ready`/`failed`) is EngineState state, not part of the immutable descriptor,
// so it can change without bumping the geometry catalog revision. The renderer
// adapter calls `EngineState::mark_asset_ready` / `mark_asset_failed`.
use serde::{Deserialize, Serialize};

use crate::error::{AssetError, ModelError};
use crate::math::{from_trs, transform_point};
use crate::mesh::{Bounds, GeneratedModel};
use crate::schema::{
    MAX_AUTHORED_OFFSET, MAX_EXTENT, Transform, is_valid_identifier, validate_transform,
};

/// Root schema discriminator for external-asset manifests.
pub const ASSET_SCHEMA: &str = "cinematic.asset/v1";
/// Maximum authored asset URI length (ASCII bytes; the character whitelist below
/// guarantees one byte per character).
pub const MAX_ASSET_URI_LEN: usize = 512;
/// Maximum length of a sanitized asset failure message stored in snapshots.
pub const MAX_ASSET_ERROR_LEN: usize = 256;
/// Maximum glTF scene index. glTF files have a handful of scenes at most; a huge
/// value can only be a typo, so reject it before it reaches the adapter.
pub const MAX_ASSET_SCENE_INDEX: u32 = 4_096;
/// Maximum animation clip index (same reasoning as scenes).
pub const MAX_ASSET_ANIMATION_CLIP: u32 = 4_096;
/// Provenance text caps. These are display/attribution strings only; they are
/// never fetched, so they cannot become a URI/network path.
pub const MAX_ASSET_LICENSE_LEN: usize = 64;
pub const MAX_ASSET_AUTHOR_LEN: usize = 256;
pub const MAX_ASSET_URL_LEN: usize = 512;
pub const MAX_ASSET_ATTRIBUTION_LEN: usize = 1_000;

/// One authored external-asset manifest.
///
/// `root` is required by the schema (authors must think about placement), but its
/// members default to identity/controllable so `"root": {}` is a valid identity
/// placement. All nested objects reject unknown fields; a typo never silently
/// becomes a zero-cost default.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssetFile {
    pub schema: String,
    pub id: String,
    pub name: String,
    /// Source group shown in entity/model summaries. Defaults to the id prefix
    /// before the first '.', the same convention as procedural models.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source: AssetSource,
    pub bounds: AssetBounds,
    pub root: AssetRoot,
    /// Optional authored eye/POV anchor. Stored in the descriptor for adapters and
    /// future POV work; current camera math stays bounds-derived for every model so
    /// this task cannot silently change existing behavior.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eye: Option<AssetEye>,
    /// Optional provenance/attribution metadata (open-license bookkeeping).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<AssetProvenance>,
}

/// GLB source selector. `uri` is the only required member; scene and animation use
/// the glTF defaults (scene 0, clip 0, autoplay+repeat when an animation block is
/// present).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssetSource {
    /// Document-base-relative `.glb` path. See the module header for the exact
    /// character/segment rules; validated by `validate_asset`.
    pub uri: String,
    /// glTF scene index inside the GLB. Defaults to 0.
    #[serde(default)]
    pub scene: u32,
    /// Optional default animation selection. Absent means "no animation".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation: Option<AssetAnimation>,
}

/// Declarative default animation. `clip` is the glTF animation index. `autoplay`
/// and `repeat` default to true because an idle loop is the useful default for
/// people/vehicles; authors disable them explicitly for one-shot clips.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssetAnimation {
    #[serde(default)]
    pub clip: u32,
    #[serde(default = "default_true")]
    pub autoplay: bool,
    #[serde(default = "default_true")]
    pub repeat: bool,
}

/// Declared local-space AABB. Core never derives this from mesh data; the author
/// (or an offline exporter) supplies it. Bounds are finite, each component within
/// ±`MAX_EXTENT`, and `min < max` on every axis (a zero-thickness axis has no
/// pivot/radius and is rejected in this iteration).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssetBounds {
    pub min: [f64; 3],
    pub max: [f64; 3],
}

/// Root composition transform + possession flag. `transform` maps declared local
/// bounds into scene space (same TRS convention as procedural model nodes:
/// translation, Euler degrees applied Ry*Rx*Rz, positive scale only). `controllable`
/// is honored here as the model-root equivalent (default true).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct AssetRoot {
    pub transform: Transform,
    pub controllable: bool,
}

impl Default for AssetRoot {
    fn default() -> Self {
        Self {
            transform: Transform::default(),
            controllable: true,
        }
    }
}

/// Authored eye/POV anchor. `offset` is relative to the **transformed scene bounds
/// center** (`GeneratedModel::bounds.center()`) in scene axes/world units, matching
/// cutscene entity-key offsets. Keeping it scene-space (not local) avoids hiding a
/// rotation/scale application in camera code.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssetEye {
    pub offset: [f64; 3],
}

/// Optional provenance/attribution metadata. Keys are single words so the same
/// shape can be re-serialized into camelCase snapshots without a second type.
/// `url` is attribution-only: core never fetches it, and it must be an explicit
/// `http(s)://` link (not a relative filesystem path that could be mistaken for an
/// asset URI).
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct AssetProvenance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attribution: Option<String>,
}

/// Readiness of one registered external asset. Lives in EngineState, never in the
/// immutable `GeneratedModel`/descriptor, because descriptors are cloned into the
/// renderer on catalog revision and readiness must not force a respawn.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetStatus {
    /// Registered synchronously; the adapter has not reported a result yet.
    #[default]
    Pending,
    /// The adapter loaded and spawned the GLB successfully.
    Ready,
    /// The adapter reported a load/spawn failure. Terminal for this registration;
    /// retry = unload + register again.
    Failed,
}

impl AssetStatus {
    /// Snapshot/JS string (`pending|ready|failed`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Ready => "ready",
            Self::Failed => "failed",
        }
    }
}

/// Resolved descriptor stored on `GeneratedModel::asset`. All values are the
/// validated f32 form the renderer consumes; local bounds are retained alongside
/// the transformed `GeneratedModel::bounds` so adapters/debug tools can verify the
/// placement without re-parsing the manifest.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetDescriptor {
    /// Per-registration counter stamped by EngineState. A reload with the same
    /// model id/URI gets a new generation, which is how the adapter detects a
    /// fresh registration even when unload+load happened between two frames.
    /// Pure generation (not authored JSON) always starts at 0.
    pub generation: u64,
    /// Same safe relative URI that was authored (never resolved/fetched in core).
    pub uri: String,
    pub scene: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<AssetAnimation>,
    /// Declared local-space AABB (pre root transform), as authored.
    pub local_bounds: AssetLocalBounds,
    /// Root composition transform + controllable flag. The renderer applies this
    /// to the GLB under the `render_pose` root.
    pub root: AssetRootTransform,
    /// Scene-space eye offset from `bounds.center()`, when authored.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eye: Option<[f32; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance: Option<AssetProvenance>,
}

/// Declared local AABB in renderer precision. `min < max` per axis is guaranteed by
/// validation of the source manifest.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetLocalBounds {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

/// Root placement in renderer precision. Runtime heading/pivot still come from
/// `GeneratedModel::bounds`; this transform only positions the imported scene.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRootTransform {
    pub translation: [f32; 3],
    pub rotation_deg: [f32; 3],
    pub scale: [f32; 3],
    pub controllable: bool,
}

fn default_true() -> bool {
    true
}

/// Parse and validate a `cinematic.asset/v1` manifest. Semantic checks that a JSON
/// Schema cannot express (URI segment safety, min<max, finite values, transformed
/// bounds) run here before the document is returned.
pub fn parse_asset_json(json: &str) -> Result<AssetFile, AssetError> {
    let file: AssetFile = serde_json::from_str(json).map_err(|err| AssetError::Json {
        message: err.to_string(),
    })?;
    validate_asset(&file)?;
    Ok(file)
}

/// Validate one manifest. Called by `parse_asset_json` and `generate_asset_model`
/// so callers that construct `AssetFile` values directly still get every check.
pub fn validate_asset(file: &AssetFile) -> Result<(), AssetError> {
    // Header rules mirror validate_file_header (schema.rs) so ids/groups/names
    // behave identically across procedural and external records.
    if file.schema != ASSET_SCHEMA {
        return Err(AssetError::WrongSchema {
            expected: ASSET_SCHEMA,
            actual: file.schema.clone(),
        });
    }
    if !is_valid_identifier(&file.id) {
        return Err(AssetError::InvalidAssetId {
            id: file.id.clone(),
        });
    }
    let name = file.name.trim();
    if name.is_empty() || file.name.chars().count() > 128 {
        return Err(AssetError::InvalidAssetName {
            name: file.name.clone(),
        });
    }
    if let Some(group) = &file.group
        && (!is_valid_identifier(group) || group.len() > 64)
    {
        return Err(AssetError::InvalidAssetGroup {
            group: group.clone(),
        });
    }
    if let Some(description) = &file.description
        && description.chars().count() > 1_000
    {
        return Err(AssetError::InvalidValue {
            path: file.id.clone(),
            field: "description",
            reason: "must be at most 1000 characters".to_owned(),
        });
    }

    validate_asset_uri(&file.source.uri, &file.id)?;
    if file.source.scene > MAX_ASSET_SCENE_INDEX {
        return Err(AssetError::InvalidValue {
            path: file.id.clone(),
            field: "source.scene",
            reason: format!(
                "must be <= {MAX_ASSET_SCENE_INDEX} (got {})",
                file.source.scene
            ),
        });
    }
    if let Some(animation) = &file.source.animation
        && animation.clip > MAX_ASSET_ANIMATION_CLIP
    {
        return Err(AssetError::InvalidValue {
            path: file.id.clone(),
            field: "source.animation.clip",
            reason: format!(
                "must be <= {MAX_ASSET_ANIMATION_CLIP} (got {})",
                animation.clip
            ),
        });
    }

    validate_asset_bounds(&file.bounds, &file.id)?;
    validate_root(&file.root, &file.id)?;
    // Reject f32-degenerate placements during parsing as well: the renderer-facing
    // contract is f32, so a manifest that only survives in f64 is not usable.
    placed_bounds(file)?;
    if let Some(eye) = &file.eye {
        for component in eye.offset {
            if !component.is_finite() || component.abs() > MAX_AUTHORED_OFFSET {
                return Err(AssetError::InvalidValue {
                    path: file.id.clone(),
                    field: "eye.offset",
                    reason: format!(
                        "value {component} is outside the finite range [-{MAX_AUTHORED_OFFSET}, {MAX_AUTHORED_OFFSET}]"
                    ),
                });
            }
        }
    }
    if let Some(provenance) = &file.provenance {
        validate_provenance(provenance, &file.id)?;
    }
    Ok(())
}

/// Deterministic scene-space AABB: transform the eight declared local-AABB corners
/// by the authored root transform, then require a finite, positive f32 extent on
/// every axis. Called by `validate_asset` (so parsing rejects f32-degenerate
/// placements) and by generation.
fn placed_bounds(file: &AssetFile) -> Result<Bounds, AssetError> {
    let (translation, rotation_deg, scale) = file.root.transform.as_f32();
    let matrix = from_trs(translation, rotation_deg, scale);
    let local_min = [
        file.bounds.min[0] as f32,
        file.bounds.min[1] as f32,
        file.bounds.min[2] as f32,
    ];
    let local_max = [
        file.bounds.max[0] as f32,
        file.bounds.max[1] as f32,
        file.bounds.max[2] as f32,
    ];
    // Deterministic corner order (x outer, then y, then z); Bounds::from_points is
    // order-independent, but tests can reproduce the same eight points.
    let mut corners = [[0.0_f32; 3]; 8];
    let mut corner = 0;
    for x in [local_min[0], local_max[0]] {
        for y in [local_min[1], local_max[1]] {
            for z in [local_min[2], local_max[2]] {
                corners[corner] = transform_point(matrix, [x, y, z]);
                corner += 1;
            }
        }
    }
    // Numeric validation bounds every factor; this is defensive against the transform
    // math ever producing inf/NaN (which must never reach snapshots).
    let bounds = Bounds::from_points(&corners).ok_or_else(|| AssetError::InvalidValue {
        path: file.id.clone(),
        field: "bounds",
        reason: "root transform produced non-finite scene bounds".to_owned(),
    })?;
    // The authored values are validated in f64, but the renderer contract is f32.
    // Sub-f32 scales/declared extents (e.g. 1e-300) collapse to a zero-size AABB,
    // which would make the pivot/radius/camera framing meaningless, so reject
    // instead of shipping an invisible-but-selectable asset.
    if bounds
        .size()
        .iter()
        .any(|extent| !extent.is_finite() || *extent <= 0.0)
    {
        return Err(AssetError::InvalidValue {
            path: file.id.clone(),
            field: "bounds",
            reason: "declared bounds/root transform collapse below f32 resolution (scene bounds need a positive extent on every axis)"
                .to_owned(),
        });
    }
    Ok(bounds)
}

/// Convert a validated manifest into the shared catalog record.
///
/// Bounds are the AABB of the eight transformed local-AABB corners. This is the
/// only bounds derivation core performs for external content; it never inspects
/// the GLB. `parts` is empty and vertex/triangle counts are 0 because core has no
/// mesh to measure — adapters may report measured metrics later; these zeros are
/// deliberately not fabricated measured counts.
pub fn generate_asset_model(file: &AssetFile) -> Result<GeneratedModel, AssetError> {
    validate_asset(file)?;

    let (translation, rotation_deg, scale) = file.root.transform.as_f32();
    // validate_asset already ran placed_bounds, so this second call only retrieves
    // the deterministic AABB; it can still fail defensively if the math ever changes.
    let bounds = placed_bounds(file)?;
    let local_min = [
        file.bounds.min[0] as f32,
        file.bounds.min[1] as f32,
        file.bounds.min[2] as f32,
    ];
    let local_max = [
        file.bounds.max[0] as f32,
        file.bounds.max[1] as f32,
        file.bounds.max[2] as f32,
    ];

    // Same fallback convention as procedural models (generate.rs): id prefix before
    // the first '.', documented in models/README.md.
    let group = file
        .group
        .clone()
        .unwrap_or_else(|| file.id.split('.').next().unwrap_or("assets").to_owned());

    let descriptor = AssetDescriptor {
        // EngineState stamps the registration generation; the pure generator has
        // no runtime identity to assign.
        generation: 0,
        uri: file.source.uri.clone(),
        scene: file.source.scene,
        animation: file.source.animation.clone(),
        local_bounds: AssetLocalBounds {
            min: local_min,
            max: local_max,
        },
        root: AssetRootTransform {
            translation,
            rotation_deg,
            scale,
            controllable: file.root.controllable,
        },
        eye: file.eye.as_ref().map(|eye| {
            [
                eye.offset[0] as f32,
                eye.offset[1] as f32,
                eye.offset[2] as f32,
            ]
        }),
        provenance: file.provenance.clone(),
    };

    Ok(GeneratedModel {
        id: file.id.clone(),
        name: file.name.clone(),
        group,
        description: file.description.clone(),
        controllable: file.root.controllable,
        // No core-generated geometry: the renderer spawns the imported scene.
        parts: Vec::new(),
        bounds,
        vertex_count: 0,
        triangle_count: 0,
        // EngineState stamps the per-registration generation after generation.
        registration: 0,
        // Cutscenes stay a procedural-model authoring feature in this iteration;
        // external roots are valid cutscene *track targets* through the shared
        // catalog id/bounds machinery.
        cutscene: None,
        asset: Some(descriptor),
        // Asset records describe one GLB root; assemblies describe a modular leaf
        // tree (assembly.rs) and are the only source of this descriptor.
        assembly: None,
    })
}

/// Sanitize an adapter-reported failure string for snapshots.
///
/// Rules (deterministic, no filesystem/URL knowledge):
///   * control characters (newlines, tabs, ANSI escapes) become single spaces so a
///     snapshot stays one printable line;
///   * whitespace runs collapse to one space and leading/trailing space is trimmed;
///   * the result is capped at `MAX_ASSET_ERROR_LEN` characters;
///   * a blank message becomes "asset failed to load".
///
/// This is presentation only: the raw error stays in the adapter/logs.
pub fn sanitize_asset_error(raw: &str) -> String {
    let mut out = String::new();
    let mut last_space = true;
    let mut chars = 0_usize;
    for ch in raw.chars() {
        if chars >= MAX_ASSET_ERROR_LEN {
            break;
        }
        let mapped = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if mapped == ' ' {
            // Collapse runs and drop leading spaces in one place; trailing space is
            // trimmed after the loop.
            if last_space {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        out.push(mapped);
        chars += 1;
    }
    let trimmed = out.trim_end();
    if trimmed.is_empty() {
        "asset failed to load".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Reuse the procedural transform validator so scale/translation/Euler limits and
/// error wording stay identical across both formats. `validate_transform` only
/// returns `InvalidValue`; the fallback keeps this function panic-free for future
/// error variants.
fn validate_root(root: &AssetRoot, path: &str) -> Result<(), AssetError> {
    match validate_transform(&root.transform, path) {
        Ok(()) => Ok(()),
        Err(ModelError::InvalidValue {
            path,
            field,
            reason,
        }) => Err(AssetError::InvalidValue {
            path,
            field,
            reason,
        }),
        Err(other) => Err(AssetError::InvalidValue {
            path: path.to_owned(),
            field: "root.transform",
            reason: other.to_string(),
        }),
    }
}

/// Declared local bounds: finite, inside ±`MAX_EXTENT` per component, and strictly
/// increasing so every axis has a positive extent (zero-thickness bounds would make
/// the pivot/radius degenerate).
fn validate_asset_bounds(bounds: &AssetBounds, path: &str) -> Result<(), AssetError> {
    for (field, values) in [("bounds.min", &bounds.min), ("bounds.max", &bounds.max)] {
        for component in values {
            if !component.is_finite() || component.abs() > MAX_EXTENT {
                return Err(AssetError::InvalidValue {
                    path: path.to_owned(),
                    field,
                    reason: format!(
                        "value {component} is outside the finite local-extent range [-{MAX_EXTENT}, {MAX_EXTENT}]"
                    ),
                });
            }
        }
    }
    for axis in 0..3 {
        // Components were validated finite above, so >= is the exact complement of
        // "strictly increasing" (no NaN ordering to worry about).
        if bounds.min[axis] >= bounds.max[axis] {
            return Err(AssetError::InvalidValue {
                path: path.to_owned(),
                field: "bounds",
                reason: format!(
                    "axis {axis} must satisfy min < max with a positive extent (got {} .. {})",
                    bounds.min[axis], bounds.max[axis]
                ),
            });
        }
    }
    Ok(())
}

/// Safe same-origin asset URI. Deliberately a whitelist rather than a blacklist:
/// anything not needed by a relative `.glb` path is rejected, so schemes,
/// authorities, queries, fragments, percent-encoding and Windows separators can
/// never slip through. Rules are documented in the module header and
/// assets/README.md; models/schema.json carries the structural mirror.
fn validate_asset_uri(uri: &str, path: &str) -> Result<(), AssetError> {
    let invalid = |reason: &str| AssetError::InvalidValue {
        path: path.to_owned(),
        field: "source.uri",
        reason: reason.to_owned(),
    };
    if uri.is_empty() {
        return Err(invalid("must not be empty"));
    }
    if !uri.is_ascii() {
        return Err(invalid(
            "must be ASCII letters, digits, '.', '-', '_', '~' and '/' only",
        ));
    }
    if uri.len() > MAX_ASSET_URI_LEN {
        return Err(invalid(&format!(
            "must be at most {MAX_ASSET_URI_LEN} bytes"
        )));
    }
    // No leading slash: Vite builds this app with base './' and serves it from a
    // project sub-path, so only document-base-relative paths resolve.
    if uri.starts_with('/') {
        return Err(invalid(
            "must be relative to the document base; a leading '/' is not allowed",
        ));
    }
    if uri.contains('\\') {
        return Err(invalid("must use '/' separators, not '\\'"));
    }
    if uri.contains(':') {
        return Err(invalid(
            "must not contain a scheme/authority (absolute and protocol-relative URIs are rejected)",
        ));
    }
    if uri.contains('%') {
        return Err(invalid(
            "percent-encoding is not allowed; author the literal ASCII path",
        ));
    }
    if uri.contains('?') || uri.contains('#') {
        return Err(invalid(
            "query strings and fragments are not allowed in an asset URI",
        ));
    }
    if !uri
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '-' | '_' | '~'))
    {
        return Err(invalid(
            "only ASCII letters, digits, '.', '-', '_', '~' and '/' are allowed",
        ));
    }
    if !uri.ends_with(".glb") {
        return Err(invalid(
            "must end with lowercase .glb (this format describes single-file GLB sources)",
        ));
    }
    // A path segment of "." or ".." (or an empty segment from "//") can escape the
    // intended directory or alias another asset; reject both explicitly.
    if uri
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(invalid("must not contain empty, '.' or '..' path segments"));
    }
    if uri
        .rsplit('/')
        .next()
        .is_some_and(|file| file.len() <= ".glb".len())
    {
        return Err(invalid(
            "must name a file before the .glb extension (e.g. assets/people/name.glb)",
        ));
    }
    Ok(())
}

fn validate_provenance(provenance: &AssetProvenance, path: &str) -> Result<(), AssetError> {
    let validate_text = |field: &'static str, value: &str, max: usize| -> Result<(), AssetError> {
        if value.trim().is_empty()
            || value.chars().count() > max
            || value.chars().any(char::is_control)
        {
            return Err(AssetError::InvalidValue {
                path: path.to_owned(),
                field,
                reason: format!("must be 1..={max} non-blank printable characters when present"),
            });
        }
        Ok(())
    };
    if let Some(license) = &provenance.license {
        validate_text("provenance.license", license, MAX_ASSET_LICENSE_LEN)?;
    }
    if let Some(author) = &provenance.author {
        validate_text("provenance.author", author, MAX_ASSET_AUTHOR_LEN)?;
    }
    if let Some(attribution) = &provenance.attribution {
        validate_text(
            "provenance.attribution",
            attribution,
            MAX_ASSET_ATTRIBUTION_LEN,
        )?;
    }
    if let Some(url) = &provenance.url {
        // Attribution-only link: it must look like an explicit web URL. It is never
        // fetched by core, but rejecting relative/whitespace strings keeps authors
        // from confusing it with `source.uri`.
        if !(url.starts_with("https://") || url.starts_with("http://"))
            || url.len() > MAX_ASSET_URL_LEN
            || url.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(AssetError::InvalidValue {
                path: path.to_owned(),
                field: "provenance.url",
                reason: format!(
                    "must be an explicit http:// or https:// URL of at most {MAX_ASSET_URL_LEN} bytes without whitespace"
                ),
            });
        }
    }
    Ok(())
}
