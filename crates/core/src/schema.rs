// Universal authored-model schema (cinematic.model/v1).
//
// This is the ONLY asset input format: JSON written by a human or generator.
// There is deliberately no binary loader, glTF, texture, font, HDRI, or network
// fetch in the engine. Everything visible is produced by `generate.rs` from these
// values, which is why the format is renderer-neutral and camera/control logic can
// be unit-tested without a GPU.
//
// LIMITS below are the wasm-safe cap. They are also stated in models/schema.json
// and models/README.md; keep all three in sync when changing a number.
use serde::{Deserialize, Serialize};

use crate::error::ModelError;
use crate::math::clamp_finite;

/// Root schema discriminator.
pub const MODEL_SCHEMA: &str = "cinematic.model/v1";
/// Snapshot schema emitted by EngineState (see engine.rs).
pub const SNAPSHOT_SCHEMA: &str = "cinematic.snapshot/v1";

/// Maximum flattened parts per model.
pub const MAX_PARTS: usize = 512;
/// Maximum authored node depth, counting the root node as depth 0.
pub const MAX_DEPTH: usize = 16;
/// Maximum generated vertices across all parts of one model (wasm safety cap).
pub const MAX_VERTICES_PER_MODEL: usize = 500_000;
/// Maximum generated vertices for one part.
pub const MAX_VERTICES_PER_PART: usize = 300_000;
/// Maximum radial/longitudinal/heightfield segments on one axis.
pub const MAX_SEGMENTS: u32 = 256;
/// Maximum width/height/radius/depth in authored units (10 km at 1 unit = 1 m).
pub const MAX_EXTENT: f64 = 10_000.0;
/// Maximum translation/rotation magnitude in authored units (keeps f32 finite).
pub const MAX_AUTHORED_OFFSET: f64 = 100_000.0;
/// Maximum scale component. Values above this make derived bounds/snapshots huge.
pub const MAX_SCALE: f64 = 1_000.0;
/// Maximum length of an authored model/part/group identifier.
pub const MAX_IDENTIFIER_LEN: usize = 128;
/// Maximum length of a part name (path segment).
pub const MAX_PART_NAME_LEN: usize = 64;
/// Maximum wave terms attached to one animated heightfield leaf. A small cap keeps
/// per-frame wasm work predictable; JSON cannot smuggle an unbounded sine sum.
pub const MAX_WAVE_TERMS_PER_NODE: usize = 4;
/// Maximum vertices that may be updated per frame across one model's animated
/// parts. Static geometry is unaffected by this budget.
pub const MAX_ANIMATED_VERTICES_PER_MODEL: usize = 30_000;
/// Maximum wave amplitude in authored units. Bounded so a mistyped generator
/// cannot send the surface hundreds of units out of the scene.
pub const MAX_WAVE_AMPLITUDE: f64 = 4.0;
/// Maximum wave travel speed in authored units per second (phase remains finite).
pub const MAX_WAVE_SPEED: f64 = 1_000.0;
/// Hard cutscene duration cap in seconds (one hour).
pub const MAX_CUTSCENE_DURATION: f64 = 3_600.0;
/// Maximum authored camera keys in one cutscene.
pub const MAX_CUTSCENE_CAMERA_KEYS: usize = 256;
/// Maximum entity presentation tracks in one cutscene.
pub const MAX_CUTSCENE_TRACKS: usize = 32;
/// Maximum keys in one entity presentation track.
pub const MAX_CUTSCENE_TRACK_KEYS: usize = 256;
/// Minimum Euclidean separation between an authored camera key's `position` and
/// `target`. A zero-length view direction has no yaw/pitch; accepting it would keep
/// stale orbit angles and could point the renderer at itself. Small enough that any
/// deliberate shot passes, large enough to survive the f32 camera snapshot.
pub const MIN_CAMERA_TARGET_DISTANCE: f64 = 1.0e-4;

/// Parse a model file from JSON and validate the file header. Geometry validation
/// happens in `generate_model` because it needs the full contextual path; parse
/// errors are mapped to the same ModelError surface used by the rest of the API.
pub fn parse_model_json(json: &str) -> Result<ModelFile, ModelError> {
    let file: ModelFile = serde_json::from_str(json).map_err(|err| ModelError::Json {
        message: err.to_string(),
    })?;
    validate_file_header(&file)?;
    Ok(file)
}

/// One authored model file. `root` is the scene subtree authored for this entity;
/// its transform places the model in the shared scene, and its bounds center is
/// the pivot for runtime possession rotation.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ModelFile {
    pub schema: String,
    pub id: String,
    pub name: String,
    /// Source group shown in entity summaries. Defaults to the id prefix before
    /// the first '.', so third-party generators can rely on that convention.
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub root: ModelNode,
    /// Optional authored cutscene for this model root. Cutscene ids are unique
    /// across the loaded catalog; unlinking the source model also unregisters it.
    /// Additive field: files without `cutscene` behave exactly as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cutscene: Option<Cutscene>,
}

/// Recursive authored node. `parts` and `children` are aliases for the same array;
/// `parts` is canonical. A node may be a leaf (geometry), a group (parts only), or
/// a leaf with attached children (geometry + parts) — all flatten recursively.
#[derive(Debug, Clone, Deserialize, Serialize, Default, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ModelNode {
    /// Identifier for this node; used in part paths/summaries. Must be a safe
    /// [A-Za-z0-9._-] token when present.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub geometry: Option<Geometry>,
    #[serde(default)]
    pub transform: Option<Transform>,
    #[serde(default)]
    pub material: Option<Material>,
    /// Child nodes. `children` is accepted as an alias for readability in
    /// generated files; both names map to this Vec.
    #[serde(default, alias = "children")]
    pub parts: Vec<ModelNode>,
    /// Honored only on the model root. Nested values are accepted for schema
    /// uniformity but ignored. Defaults to true.
    #[serde(default)]
    pub controllable: Option<bool>,
    /// Optional declarative procedural motion. Supported only on a heightfield
    /// leaf whose baked surface is XZ-aligned; unknown kinds are a JSON parse
    /// error, never silently ignored. Empty means static geometry.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub motion: Vec<Motion>,
}

/// Declarative, non-executable motion descriptor. The only supported kind is a
/// traveling sine wave over a heightfield; adding future algorithms is a schema
/// extension, not an embedded scripting language.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Motion {
    /// displacement(x,z,t) = A*sin(k*(dirx*x + dirz*z) - k*speed*t + phase),
    /// k = 2*pi/wavelength, dir normalized on XZ at load time.
    Wave {
        amplitude: f64,
        wavelength: f64,
        speed: f64,
        #[serde(default)]
        phase: f64,
        #[serde(default = "default_wave_direction")]
        direction: [f64; 2],
    },
}

fn default_wave_direction() -> [f64; 2] {
    [1.0, 0.0]
}

/// Root-level cutscene definition. Camera keys are shared world-space poses;
/// tracks are optional presentation overrides for loaded model roots. All times
/// are seconds and must be strictly increasing within each key list.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Cutscene {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub duration: f64,
    #[serde(default, rename = "loop")]
    pub looping: bool,
    /// At least two keys; clamped/hold behavior covers times before/after keys.
    pub camera: Vec<CameraKey>,
    #[serde(default)]
    pub tracks: Vec<EntityTrack>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct CameraKey {
    pub time: f64,
    pub position: [f64; 3],
    pub target: [f64; 3],
    #[serde(default)]
    pub easing: CameraEasing,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CameraEasing {
    Linear,
    #[default]
    Smoothstep,
}

impl CameraEasing {
    /// Map normalized segment progress to eased progress. Smoothstep is the
    /// default because cinematic camera moves read as mechanical when linear.
    pub fn apply(self, t: f64) -> f64 {
        let t = t.clamp(0.0, 1.0);
        match self {
            Self::Linear => t,
            Self::Smoothstep => t * t * (3.0 - 2.0 * t),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct EntityTrack {
    /// Loaded model id whose presentation is overridden while the cutscene is
    /// active. Missing targets are reported in snapshot unresolvedTargets.
    pub target: String,
    pub keys: Vec<EntityKey>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct EntityKey {
    pub time: f64,
    /// Presentation offset from the authored bounds center, in world units.
    #[serde(default)]
    pub offset: [f64; 3],
    /// Absolute presentation heading around +Y. RuntimePose is never mutated.
    #[serde(default)]
    pub heading_deg: f64,
    #[serde(default)]
    pub easing: CameraEasing,
}

/// Geometry primitives supported by the procedural generator. All are flat-shaded
/// where appropriate (cuboid/caps) or smooth-shaded (sphere/cylinder sides), and
/// all emitted triangles are counter-clockwise when viewed from outside.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Geometry {
    /// Axis-aligned box centered at the node origin.
    Cuboid { size: [f64; 3] },
    /// Y-axis cylinder centered at the node origin, with smooth sides + flat caps.
    Cylinder {
        radius: f64,
        height: f64,
        segments: u32,
    },
    /// UV sphere centered at the node origin. `segments` is longitude, `rings` is
    /// latitude divisions (top to bottom); smooth normals equal normalized position.
    UvSphere {
        radius: f64,
        segments: u32,
        rings: u32,
    },
    /// Single-sided heightfield surface in the XZ plane, centered at the node
    /// origin, with analytic seeded waves and optional radial island falloff.
    Heightfield {
        size: [f64; 2],
        segments: [u32; 2],
        height: f64,
        seed: u64,
        #[serde(default)]
        falloff: HeightFalloff,
    },
    /// Grouping primitive. Children are flattened; a composite does not emit a
    /// mesh itself. Equivalent to a node with only `parts`.
    Composite { parts: Vec<ModelNode> },
}

/// Island-style radial taper for heightfields. `None` keeps the seeded wave height
/// across the whole rectangle; `Radial` smoothsteps to zero at the rectangle edges.
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HeightFalloff {
    #[default]
    None,
    Radial,
}

/// Language-neutral material. Colors are LINEAR RGBA/RGB in [0,1]; no textures or
/// file references exist. Alpha is accepted for future renderers but the Bevy
/// adapter currently renders opaque materials (the format documents this).
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Material {
    pub base_color: [f64; 4],
    pub roughness: f64,
    pub metallic: f64,
    pub emissive: [f64; 3],
}

impl Default for Material {
    fn default() -> Self {
        Self {
            base_color: [0.8, 0.8, 0.82, 1.0],
            roughness: 0.6,
            metallic: 0.0,
            emissive: [0.0, 0.0, 0.0],
        }
    }
}

/// Authored TRS. Rotation is Euler degrees and composes as Ry*Rx*Rz. Positive
/// scale only (validated): negative/mirrored scale is rejected because it would
/// flip the authored CCW winding.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Transform {
    pub translation: [f64; 3],
    pub rotation_deg: [f64; 3],
    pub scale: [f64; 3],
}

impl Default for Transform {
    fn default() -> Self {
        Self {
            translation: [0.0, 0.0, 0.0],
            rotation_deg: [0.0, 0.0, 0.0],
            scale: [1.0, 1.0, 1.0],
        }
    }
}

impl Transform {
    /// f32 view for the generator. Validation guarantees every value is finite and
    /// positive-scale; no clamping happens here, so geometry is exactly authored.
    pub fn as_f32(&self) -> ([f32; 3], [f32; 3], [f32; 3]) {
        (
            [
                self.translation[0] as f32,
                self.translation[1] as f32,
                self.translation[2] as f32,
            ],
            [
                self.rotation_deg[0] as f32,
                self.rotation_deg[1] as f32,
                self.rotation_deg[2] as f32,
            ],
            [
                self.scale[0] as f32,
                self.scale[1] as f32,
                self.scale[2] as f32,
            ],
        )
    }
}

/// Identifier rule shared by model ids, groups, and part/group names. Kept
/// deliberately boring ASCII: these strings end up in entity ids, snapshot JSON,
/// and dashboard URL-ish keys.
pub fn is_valid_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    value.len() <= MAX_IDENTIFIER_LEN
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Part names are path segments, so they are identifiers but shorter.
pub fn is_valid_part_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_PART_NAME_LEN
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Header validation: schema discriminator, id/group syntax, name bounds. Called
/// by both `parse_model_json` and `generate_model` so callers that construct
/// ModelFile structs directly still get the same checks.
pub fn validate_file_header(file: &ModelFile) -> Result<(), ModelError> {
    if file.schema != MODEL_SCHEMA {
        return Err(ModelError::WrongSchema {
            expected: MODEL_SCHEMA,
            actual: file.schema.clone(),
        });
    }
    if !is_valid_identifier(&file.id) {
        return Err(ModelError::InvalidModelId {
            id: file.id.clone(),
        });
    }
    let name = file.name.trim();
    if name.is_empty() || name.chars().count() > 128 {
        return Err(ModelError::InvalidModelName {
            name: file.name.clone(),
        });
    }
    if let Some(group) = &file.group
        && (!is_valid_identifier(group) || group.len() > 64)
    {
        return Err(ModelError::InvalidModelGroup {
            group: group.clone(),
        });
    }
    if let Some(description) = &file.description
        && description.chars().count() > 1_000
    {
        return Err(ModelError::InvalidValue {
            path: file.id.clone(),
            field: "description",
            reason: "must be at most 1000 characters".to_owned(),
        });
    }
    if let Some(cutscene) = &file.cutscene {
        validate_cutscene(cutscene, &file.id)?;
    }
    Ok(())
}

/// Validate one optional cutscene. Camera/track times are checked in f64 before
/// any runtime storage so NaN/overflow cannot reach the interpolation code. Key
/// times must be strictly increasing; equal times make the segment undefined.
pub fn validate_cutscene(cutscene: &Cutscene, path: &str) -> Result<(), ModelError> {
    if !is_valid_identifier(&cutscene.id) {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "cutscene.id",
            reason: format!(
                "\"{}\" must match [A-Za-z0-9][A-Za-z0-9._-] and be at most {MAX_IDENTIFIER_LEN} chars",
                cutscene.id
            ),
        });
    }
    if let Some(name) = &cutscene.name
        && (name.trim().is_empty() || name.chars().count() > 128)
    {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "cutscene.name",
            reason: "must be 1..=128 non-blank characters when present".to_owned(),
        });
    }
    if !cutscene.duration.is_finite()
        || cutscene.duration <= 0.0
        || cutscene.duration > MAX_CUTSCENE_DURATION
    {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "cutscene.duration",
            reason: format!(
                "must be finite, > 0 and <= {MAX_CUTSCENE_DURATION} (got {})",
                cutscene.duration
            ),
        });
    }
    if cutscene.camera.len() < 2 || cutscene.camera.len() > MAX_CUTSCENE_CAMERA_KEYS {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "cutscene.camera",
            reason: format!(
                "must contain 2..={MAX_CUTSCENE_CAMERA_KEYS} keys (got {})",
                cutscene.camera.len()
            ),
        });
    }
    let mut previous_time = f64::NEG_INFINITY;
    for (index, key) in cutscene.camera.iter().enumerate() {
        validate_cutscene_time(
            path,
            "cutscene.camera.time",
            index,
            key.time,
            cutscene.duration,
            previous_time,
        )?;
        previous_time = key.time;
        for component in key.position {
            validate_finite_in_range(
                path,
                "cutscene.camera.position",
                component,
                -MAX_AUTHORED_OFFSET,
                MAX_AUTHORED_OFFSET,
            )?;
        }
        for component in key.target {
            validate_finite_in_range(
                path,
                "cutscene.camera.target",
                component,
                -MAX_AUTHORED_OFFSET,
                MAX_AUTHORED_OFFSET,
            )?;
        }
        // Degenerate keys (position == target) carry no view direction. The sampler
        // interpolates position and target independently, so reject the authored
        // endpoints here before stale orbit angles can survive a play/seek. This is
        // checked in f64 with an isotropic length so it is independent of axis order
        // and bounded like every other camera field above.
        let dx = key.position[0] - key.target[0];
        let dy = key.position[1] - key.target[1];
        let dz = key.position[2] - key.target[2];
        if (dx * dx + dy * dy + dz * dz).sqrt() <= MIN_CAMERA_TARGET_DISTANCE {
            return Err(ModelError::InvalidValue {
                path: path.to_owned(),
                field: "cutscene.camera.position",
                reason: format!(
                    "camera key {index} position and target must differ by more than {MIN_CAMERA_TARGET_DISTANCE} (direction is undefined)"
                ),
            });
        }
    }
    if cutscene.tracks.len() > MAX_CUTSCENE_TRACKS {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "cutscene.tracks",
            reason: format!(
                "at most {MAX_CUTSCENE_TRACKS} tracks are allowed (got {})",
                cutscene.tracks.len()
            ),
        });
    }
    let mut seen_targets = std::collections::HashSet::new();
    for (track_index, track) in cutscene.tracks.iter().enumerate() {
        if !is_valid_identifier(&track.target) {
            return Err(ModelError::InvalidValue {
                path: path.to_owned(),
                field: "cutscene.tracks.target",
                reason: format!(
                    "target \"{}\" must match [A-Za-z0-9][A-Za-z0-9._-] and be at most {MAX_IDENTIFIER_LEN}",
                    track.target
                ),
            });
        }
        if !seen_targets.insert(track.target.as_str()) {
            return Err(ModelError::InvalidValue {
                path: path.to_owned(),
                field: "cutscene.tracks.target",
                reason: format!("duplicate track target \"{}\"", track.target),
            });
        }
        if track.keys.is_empty() || track.keys.len() > MAX_CUTSCENE_TRACK_KEYS {
            return Err(ModelError::InvalidValue {
                path: path.to_owned(),
                field: "cutscene.tracks.keys",
                reason: format!(
                    "track {track_index} must contain 1..={MAX_CUTSCENE_TRACK_KEYS} keys (got {})",
                    track.keys.len()
                ),
            });
        }
        let mut previous_time = f64::NEG_INFINITY;
        for (index, key) in track.keys.iter().enumerate() {
            validate_cutscene_time(
                path,
                "cutscene.tracks.keys.time",
                index,
                key.time,
                cutscene.duration,
                previous_time,
            )?;
            previous_time = key.time;
            for component in key.offset {
                validate_finite_in_range(
                    path,
                    "cutscene.tracks.keys.offset",
                    component,
                    -MAX_AUTHORED_OFFSET,
                    MAX_AUTHORED_OFFSET,
                )?;
            }
            validate_finite_in_range(
                path,
                "cutscene.tracks.keys.heading_deg",
                key.heading_deg,
                -MAX_AUTHORED_OFFSET,
                MAX_AUTHORED_OFFSET,
            )?;
        }
    }
    Ok(())
}

fn validate_cutscene_time(
    path: &str,
    field: &'static str,
    index: usize,
    time: f64,
    duration: f64,
    previous_time: f64,
) -> Result<(), ModelError> {
    if !time.is_finite() || time < 0.0 || time > duration {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field,
            reason: format!("key {index} time {time} must be finite and inside [0, {duration}]"),
        });
    }
    if time <= previous_time {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field,
            reason: format!(
                "key {index} time {time} must be strictly greater than {previous_time}"
            ),
        });
    }
    Ok(())
}

/// Validate wave term scalars only. Geometry/transform applicability is checked
/// by the flattener, which has the composed matrix and node path.
pub fn validate_motion(motion: &[Motion], path: &str) -> Result<(), ModelError> {
    if motion.len() > MAX_WAVE_TERMS_PER_NODE {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field: "motion",
            reason: format!(
                "at most {MAX_WAVE_TERMS_PER_NODE} wave terms per leaf (got {})",
                motion.len()
            ),
        });
    }
    for term in motion {
        match term {
            Motion::Wave {
                amplitude,
                wavelength,
                speed,
                phase,
                direction,
            } => {
                validate_finite_in_range(
                    path,
                    "motion.amplitude",
                    *amplitude,
                    0.0,
                    MAX_WAVE_AMPLITUDE,
                )?;
                if !wavelength.is_finite() || *wavelength <= 0.0 || *wavelength > MAX_EXTENT {
                    return Err(ModelError::InvalidValue {
                        path: path.to_owned(),
                        field: "motion.wavelength",
                        reason: format!(
                            "must be finite, > 0 and <= {MAX_EXTENT} (got {wavelength})"
                        ),
                    });
                }
                // The public renderer descriptor stores f32. A positive f64 such as
                // 1e-40 casts to an f32 subnormal (or 0 below ~1.4e-45) and produces
                // a static/ill-conditioned term, so reject non-normal values here
                // instead of silently shipping a wave the renderer cannot use.
                let wavelength_f32 = *wavelength as f32;
                if !wavelength_f32.is_normal() || wavelength_f32 <= 0.0 {
                    return Err(ModelError::InvalidValue {
                        path: path.to_owned(),
                        field: "motion.wavelength",
                        reason: format!(
                            "must remain a finite normal f32 > 0 after conversion (got {wavelength})"
                        ),
                    });
                }
                if !speed.is_finite() || *speed <= 0.0 || *speed > MAX_WAVE_SPEED {
                    return Err(ModelError::InvalidValue {
                        path: path.to_owned(),
                        field: "motion.speed",
                        reason: format!(
                            "must be finite, > 0 and <= {MAX_WAVE_SPEED} (got {speed})"
                        ),
                    });
                }
                let speed_f32 = *speed as f32;
                if !speed_f32.is_normal() || speed_f32 <= 0.0 {
                    return Err(ModelError::InvalidValue {
                        path: path.to_owned(),
                        field: "motion.speed",
                        reason: format!(
                            "must remain a finite normal f32 > 0 after conversion (got {speed})"
                        ),
                    });
                }
                validate_finite_in_range(
                    path,
                    "motion.phase",
                    *phase,
                    -MAX_AUTHORED_OFFSET,
                    MAX_AUTHORED_OFFSET,
                )?;
                for component in direction {
                    validate_finite_in_range(
                        path,
                        "motion.direction",
                        *component,
                        -MAX_AUTHORED_OFFSET,
                        MAX_AUTHORED_OFFSET,
                    )?;
                }
                let length = (direction[0] * direction[0] + direction[1] * direction[1]).sqrt();
                if !length.is_finite() || length <= 1.0e-9 {
                    return Err(ModelError::InvalidValue {
                        path: path.to_owned(),
                        field: "motion.direction",
                        reason: "must be a non-zero finite [x, z] vector".to_owned(),
                    });
                }
            }
        }
    }
    Ok(())
}

/// Validate one transform. Values are checked in f64 before f32 conversion so
/// 1e400-style JSON overflow and NaN-likes cannot slip through.
pub fn validate_transform(transform: &Transform, path: &str) -> Result<(), ModelError> {
    for value in &transform.translation {
        validate_finite_in_range(
            path,
            "transform.translation",
            *value,
            -MAX_AUTHORED_OFFSET,
            MAX_AUTHORED_OFFSET,
        )?;
    }
    for value in &transform.rotation_deg {
        validate_finite_in_range(
            path,
            "transform.rotation_deg",
            *value,
            -MAX_AUTHORED_OFFSET,
            MAX_AUTHORED_OFFSET,
        )?;
    }
    for value in &transform.scale {
        if !value.is_finite() || *value <= 0.0 || *value > MAX_SCALE {
            return Err(ModelError::InvalidValue {
                path: path.to_owned(),
                field: "transform.scale",
                reason: format!(
                    "each component must be finite, > 0 and <= {MAX_SCALE} (got {value})"
                ),
            });
        }
    }
    Ok(())
}

/// Validate a material. Linear color components are constrained to [0,1]; this
/// keeps emissive sane and makes the Bevy conversion lossless.
pub fn validate_material(material: &Material, path: &str) -> Result<(), ModelError> {
    for value in &material.base_color {
        validate_finite_in_range(path, "material.base_color", *value, 0.0, 1.0)?;
    }
    for value in &material.emissive {
        validate_finite_in_range(path, "material.emissive", *value, 0.0, 1.0)?;
    }
    validate_finite_in_range(path, "material.roughness", material.roughness, 0.0, 1.0)?;
    validate_finite_in_range(path, "material.metallic", material.metallic, 0.0, 1.0)?;
    Ok(())
}

/// Geometry-specific validation. `path` is the authored node path used in errors.
/// Segment limits are shared with the JSON Schema description. Composite children
/// are validated when flattened (they need inherited context).
pub fn validate_geometry(geometry: &Geometry, path: &str) -> Result<(), ModelError> {
    match geometry {
        Geometry::Cuboid { size } => {
            for component in size {
                validate_extent(path, "geometry.size", *component)?;
            }
        }
        Geometry::Cylinder {
            radius,
            height,
            segments,
        } => {
            validate_extent(path, "geometry.radius", *radius)?;
            validate_extent(path, "geometry.height", *height)?;
            validate_segments(path, "geometry.segments", *segments, 3)?;
        }
        Geometry::UvSphere {
            radius,
            segments,
            rings,
        } => {
            validate_extent(path, "geometry.radius", *radius)?;
            validate_segments(path, "geometry.segments", *segments, 3)?;
            validate_segments(path, "geometry.rings", *rings, 2)?;
        }
        Geometry::Heightfield {
            size,
            segments,
            height,
            ..
        } => {
            for component in size {
                validate_extent(path, "geometry.size", *component)?;
            }
            for component in segments {
                validate_segments(path, "geometry.segments", *component, 1)?;
            }
            validate_extent(path, "geometry.height", *height)?;
        }
        Geometry::Composite { parts } => {
            if parts.is_empty() {
                return Err(ModelError::EmptyComposite {
                    path: path.to_owned(),
                });
            }
        }
    }
    Ok(())
}

fn validate_finite_in_range(
    path: &str,
    field: &'static str,
    value: f64,
    min: f64,
    max: f64,
) -> Result<(), ModelError> {
    if !value.is_finite() || value < min || value > max {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field,
            reason: format!("value {value} is outside the finite range [{min}, {max}]"),
        });
    }
    Ok(())
}

fn validate_extent(path: &str, field: &'static str, value: f64) -> Result<(), ModelError> {
    if !value.is_finite() || value <= 0.0 || value > MAX_EXTENT {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field,
            reason: format!("value must be finite, > 0 and <= {MAX_EXTENT} (got {value})"),
        });
    }
    Ok(())
}

fn validate_segments(
    path: &str,
    field: &'static str,
    value: u32,
    min: u32,
) -> Result<(), ModelError> {
    if value < min || value > MAX_SEGMENTS {
        return Err(ModelError::InvalidValue {
            path: path.to_owned(),
            field,
            reason: format!("segments must be in [{min}, {MAX_SEGMENTS}] (got {value})"),
        });
    }
    Ok(())
}

/// Host-side analog movement is clamped, not validated: keyboard and dashboard
/// analog axes should saturate rather than fail a frame. NaN is treated as 0.
pub fn sanitize_axis(value: f32) -> f32 {
    clamp_finite(value, -1.0, 1.0, 0.0)
}
