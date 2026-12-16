// Renderer-neutral mesh data and generated-model records.
//
// MeshData is intentionally plain arrays: cinematic-bevy copies it straight into
// Bevy Mesh attributes, and tests can assert every value. Core computes normals;
// the renderer never recalculates them, so winding and normal orientation are part
// of this crate's contract (CCW viewed from outside, inverse-transpose transformed
// under non-uniform scale).
use serde::Serialize;

use crate::asset::AssetDescriptor;
use crate::schema::{Cutscene, Material};

/// One triangle-list mesh. All arrays are parallel except indices; indices are
/// u32 so wasm and native share one type (no per-backend narrowing branch).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshData {
    pub positions: Vec<[f32; 3]>,
    pub normals: Vec<[f32; 3]>,
    pub uvs: Vec<[f32; 2]>,
    pub indices: Vec<u32>,
}

impl MeshData {
    pub fn vertex_count(&self) -> usize {
        self.positions.len()
    }

    pub fn triangle_count(&self) -> usize {
        self.indices.len() / 3
    }

    /// Full invariant check used after generation and by tests. A failure here is
    /// an internal builder bug, not authored input; callers wrap it in
    /// ModelError::InvalidGeneratedMesh instead of panicking.
    pub fn validate(&self) -> Result<(), String> {
        if self.positions.len() != self.normals.len() {
            return Err(format!(
                "position/normal length mismatch ({} vs {})",
                self.positions.len(),
                self.normals.len()
            ));
        }
        if self.positions.len() != self.uvs.len() {
            return Err(format!(
                "position/uv length mismatch ({} vs {})",
                self.positions.len(),
                self.uvs.len()
            ));
        }
        if !self.indices.len().is_multiple_of(3) {
            return Err(format!(
                "index count {} is not divisible by 3",
                self.indices.len()
            ));
        }
        for (vertex, position) in self.positions.iter().enumerate() {
            if !position.iter().all(|v| v.is_finite()) {
                return Err(format!("vertex {vertex} has a non-finite position"));
            }
            let normal = &self.normals[vertex];
            if !normal.iter().all(|v| v.is_finite()) {
                return Err(format!("vertex {vertex} has a non-finite normal"));
            }
            let length_squared =
                normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2];
            // Normals are normalized in core; allow float noise but reject zero /
            // badly scaled vectors before they reach a shader.
            if (length_squared - 1.0).abs() > 1.0e-3 {
                return Err(format!(
                    "vertex {vertex} normal is not unit length (len²={length_squared})"
                ));
            }
            if !self.uvs[vertex].iter().all(|v| v.is_finite()) {
                return Err(format!("vertex {vertex} has a non-finite uv"));
            }
        }
        for (triangle, chunk) in self.indices.as_chunks::<3>().0.iter().enumerate() {
            for index in chunk {
                if *index as usize >= self.positions.len() {
                    return Err(format!(
                        "triangle {triangle} references vertex {index} of {}",
                        self.positions.len()
                    ));
                }
            }
            if chunk[0] == chunk[1] || chunk[1] == chunk[2] || chunk[0] == chunk[2] {
                return Err(format!("triangle {triangle} has duplicate indices"));
            }
        }
        Ok(())
    }
}

/// Axis-aligned bounds in authored/world units. Bounds are computed from baked
/// geometry (all parent transforms applied), so they are also useful for camera
/// framing and entity summaries without renderer involvement.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

impl Bounds {
    pub fn from_points(points: &[[f32; 3]]) -> Option<Self> {
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        for point in points {
            for axis in 0..3 {
                if point[axis] < min[axis] {
                    min[axis] = point[axis];
                }
                if point[axis] > max[axis] {
                    max[axis] = point[axis];
                }
            }
        }
        if min.iter().all(|v| v.is_finite()) && max.iter().all(|v| v.is_finite()) {
            Some(Self { min, max })
        } else {
            None
        }
    }

    pub fn center(&self) -> [f32; 3] {
        [
            (self.min[0] + self.max[0]) * 0.5,
            (self.min[1] + self.max[1]) * 0.5,
            (self.min[2] + self.max[2]) * 0.5,
        ]
    }

    pub fn size(&self) -> [f32; 3] {
        [
            self.max[0] - self.min[0],
            self.max[1] - self.min[1],
            self.max[2] - self.min[2],
        ]
    }

    /// Half the diagonal: rotation-invariant around `center`, which is why camera
    /// framing uses it instead of recomputing rotated AABBs every frame.
    pub fn radius(&self) -> f32 {
        let size = self.size();
        (size[0] * size[0] + size[1] * size[1] + size[2] * size[2]).sqrt() * 0.5
    }

    pub fn union(self, other: Self) -> Self {
        Self {
            min: [
                self.min[0].min(other.min[0]),
                self.min[1].min(other.min[1]),
                self.min[2].min(other.min[2]),
            ],
            max: [
                self.max[0].max(other.max[0]),
                self.max[1].max(other.max[1]),
                self.max[2].max(other.max[2]),
            ],
        }
    }

    pub fn translated(self, offset: [f32; 3]) -> Self {
        Self {
            min: [
                self.min[0] + offset[0],
                self.min[1] + offset[1],
                self.min[2] + offset[2],
            ],
            max: [
                self.max[0] + offset[0],
                self.max[1] + offset[1],
                self.max[2] + offset[2],
            ],
        }
    }
}

/// One flattened leaf: a baked mesh with its effective (inherited) material and
/// stable path. Parts are what the renderer spawns and what snapshots summarize.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedPart {
    /// Leaf name (last path segment), unique within its authored group.
    pub name: String,
    /// Full stable path: `modelId/group/part` (groups are omitted when unnamed).
    pub path: String,
    pub material: Material,
    pub mesh: MeshData,
    /// Animated wave descriptors retained for the renderer. Positions/normals in
    /// `mesh` are the static base; the renderer adds displacement at sample time.
    /// `None` means static geometry and keeps the RENDER_WORLD-only asset path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub motion: Option<Vec<WaveTerm>>,
}

/// Validated, normalized wave term kept on a generated part. Direction is unit
/// length on XZ; coordinates are baked authored model coordinates (before the
/// runtime root pose). This is data, not code: the portable algorithm lives in
/// `motion.rs` and can be extended without accepting executable expressions.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveTerm {
    pub amplitude: f32,
    pub wavelength: f32,
    pub speed: f32,
    pub phase: f32,
    pub direction: [f32; 2],
}

/// Fully generated model. `parts` are baked into shared scene coordinates; the
/// renderer only needs a root transform for runtime possession (offset + heading
/// around `bounds.center()`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedModel {
    pub id: String,
    pub name: String,
    pub group: String,
    pub description: Option<String>,
    pub controllable: bool,
    pub parts: Vec<GeneratedPart>,
    /// Scene-space bounds. Procedural models derive this from baked geometry;
    /// external assets get the AABB of `root_transform * declared local bounds`
    /// (see asset.rs). Selection/possession/cutscene math uses this unchanged.
    pub bounds: Bounds,
    pub vertex_count: usize,
    pub triangle_count: usize,
    /// Per-registration counter stamped by EngineState on every load. Kept out of
    /// serialized snapshots/model JSON (renderer-only reload detection): an
    /// unload/reload pair inside one JS tick must respawn the renderer root even
    /// when the model id/content otherwise looks identical. Procedural models now
    /// participate exactly like asset/assembly records.
    #[serde(skip)]
    pub registration: u64,
    /// Optional authored cutscene registered under `cutscene.id` while this model
    /// is loaded. `unload_model` removes both the model and this definition.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cutscene: Option<Cutscene>,
    /// Present only for `cinematic.asset/v1` records: the external GLB source
    /// descriptor (URI/scene/animation/local bounds/root placement). Such records
    /// have no generated parts and zero vertex/triangle counts until an adapter
    /// reports measured metrics; core never parses the GLB. Readiness (pending/
    /// ready/failed) lives in EngineState, deliberately outside this immutable
    /// record, so status changes never force a catalog rebuild.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<AssetDescriptor>,
    /// Present only for `cinematic.assembly/v1` records: the resolved leaf list,
    /// per-leaf transform chains, animation groups and the per-registration
    /// generation. Such records also have no generated parts; the adapter
    /// instantiates each leaf's already-loaded source scene under this root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assembly: Option<crate::assembly::AssemblyDescriptor>,
}

impl GeneratedModel {
    pub fn part_count(&self) -> usize {
        self.parts.len()
    }
}
