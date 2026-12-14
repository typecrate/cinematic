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
