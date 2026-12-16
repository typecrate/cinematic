// Deterministic procedural generation for cinematic.model/v1.
//
// Everything here is pure: given the same ModelFile, the same vertices/normals/UVs
// and indices come out (f64 analytic height waves, fixed iteration order, no RNG,
// no clocks). Tests assert exact vertex/triangle counts and winding orientation
// against the supplied normals.
//
// WINDING: every triangle is counter-clockwise when viewed from outside (the side
// its normal points toward), matching Bevy/wgpu's default front face. Transforms
// only allow positive scale, and normal_matrix rejects a non-positive determinant,
// so no authored transform can silently mirror a mesh.
use std::collections::HashSet;

use crate::error::ModelError;
use crate::math::{
    Mat4, cross, from_trs, identity, multiply, normal_matrix, normalize, rotate_y_deg, subtract,
    transform_normal, transform_point,
};
use crate::mesh::{Bounds, GeneratedModel, GeneratedPart, MeshData};
use crate::motion::normalized_wave_terms;
use crate::schema::{
    Geometry, HeightFalloff, MAX_ANIMATED_VERTICES_PER_MODEL, MAX_DEPTH, MAX_PARTS,
    MAX_VERTICES_PER_MODEL, MAX_VERTICES_PER_PART, Material, ModelFile, ModelNode,
    is_valid_part_name, validate_file_header, validate_geometry, validate_material,
    validate_motion, validate_transform,
};
use std::f32::consts::PI;

/// Generate a complete model from parsed/validated JSON types.
pub fn generate_model(file: &ModelFile) -> Result<GeneratedModel, ModelError> {
    validate_file_header(file)?;

    // Effective scene root material starts at the documented default; each node
    // may override it for its full subtree.
    let default_material = Material::default();
    let mut flattener = Flattener {
        model_id: file.id.clone(),
        parts: Vec::new(),
        used_paths: HashSet::new(),
        vertex_count: 0,
        triangle_count: 0,
        animated_vertex_count: 0,
        bounds: None,
        anonymous_parts: 0,
    };
    flattener.visit(&file.root, identity(), &default_material, &[], 0)?;

    if flattener.parts.is_empty() {
        return Err(ModelError::EmptyNode {
            path: file.id.clone(),
        });
    }
    let Some(bounds) = flattener.bounds else {
        return Err(ModelError::EmptyNode {
            path: file.id.clone(),
        });
    };
    // Group fallback convention: id prefix before the first '.'; documented in
    // models/README.md so third-party generators need not repeat it.
    let group = file
        .group
        .clone()
        .unwrap_or_else(|| file.id.split('.').next().unwrap_or("models").to_owned());

    Ok(GeneratedModel {
        id: file.id.clone(),
        name: file.name.clone(),
        group,
        description: file.description.clone(),
        controllable: file.root.controllable.unwrap_or(true),
        parts: flattener.parts,
        bounds,
        vertex_count: flattener.vertex_count,
        triangle_count: flattener.triangle_count,
        // EngineState stamps the per-registration generation after generation.
        registration: 0,
        cutscene: file.cutscene.clone(),
        // Procedural records are complete on registration: there is no external
        // source to load, so readiness has no meaning for them (asset.rs).
        asset: None,
        assembly: None,
    })
}

struct Flattener {
    model_id: String,
    parts: Vec<GeneratedPart>,
    used_paths: HashSet<String>,
    vertex_count: usize,
    triangle_count: usize,
    /// Sum of vertex counts on parts carrying wave motion; capped separately from
    /// the total model budget so a static giant cannot starve animations and an
    /// animated giant cannot exceed the per-frame wasm safety cap.
    animated_vertex_count: usize,
    bounds: Option<Bounds>,
    anonymous_parts: usize,
}

impl Flattener {
    fn visit(
        &mut self,
        node: &ModelNode,
        parent_matrix: Mat4,
        parent_material: &Material,
        segments: &[String],
        depth: usize,
    ) -> Result<(), ModelError> {
        // Node path used in errors and in the final part path; unnamed nodes still
        // get a stable (if synthetic) label at their parent path.
        let node_path = if let Some(name) = &node.name {
            let mut own_segments = segments.to_vec();
            own_segments.push(name.clone());
            self.path_for(&own_segments)
        } else {
            self.path_for(segments)
        };
        if depth > MAX_DEPTH {
            return Err(ModelError::TooDeep {
                path: node_path,
                max: MAX_DEPTH,
            });
        }
        if let Some(name) = &node.name
            && !is_valid_part_name(name)
        {
            return Err(ModelError::InvalidValue {
                path: node_path,
                field: "name",
                reason: format!(
                    "\"{name}\" must match [A-Za-z0-9][A-Za-z0-9._-] and be at most 64 chars"
                ),
            });
        }
        if let Some(transform) = &node.transform {
            validate_transform(transform, &node_path)?;
        }
        if let Some(material) = &node.material {
            validate_material(material, &node_path)?;
        }

        let local = node
            .transform
            .as_ref()
            .map(|transform| {
                let (translation, rotation, scale) = transform.as_f32();
                from_trs(translation, rotation, scale)
            })
            .unwrap_or_else(identity);
        let matrix = multiply(parent_matrix, local);
        let effective_material = node.material.as_ref().unwrap_or(parent_material);

        // Motion is accepted only where the renderer can animate meaningfully:
        // a heightfield leaf whose baked surface is still XZ-aligned. The composed
        // matrix check (not just this node's authored rotation) catches a rotated
        // ancestor; displacement is authored along world +Y after baking.
        if !node.motion.is_empty() {
            match &node.geometry {
                Some(Geometry::Heightfield { falloff, .. }) => {
                    // The animated sampler adds wave displacement across the whole
                    // authored rectangle; it has no per-vertex radial taper mask. A
                    // radial heightfield's static zero-edge shape would therefore be
                    // lost during animation. Reject the combination instead of
                    // rendering a quietly wrong asset; falloff:none is supported.
                    if *falloff != HeightFalloff::None {
                        return Err(ModelError::InvalidValue {
                            path: node_path,
                            field: "motion",
                            reason: "wave motion requires falloff: \"none\"; radial heightfields bake a static zero-edge taper that the wave sampler cannot preserve (no per-vertex mask is stored)"
                                .to_owned(),
                        });
                    }
                }
                _ => {
                    return Err(ModelError::InvalidValue {
                        path: node_path,
                        field: "motion",
                        reason: "wave motion is supported only on heightfield leaf geometry; cuboid, cylinder, uv_sphere, composite, and group nodes cannot carry motion"
                            .to_owned(),
                    });
                }
            }
            validate_motion(&node.motion, &node_path)?;
            let up = normalize([matrix[0][1], matrix[1][1], matrix[2][1]]);
            if up[1] < 0.999_9 {
                return Err(ModelError::InvalidValue {
                    path: node_path,
                    field: "motion",
                    reason: "wave heightfields must be XZ-aligned (no authored rotation on the leaf or its ancestors) so +Y displacement and analytic normals stay exact"
                        .to_owned(),
                });
            }
        }

        // A node can contain a geometry, children (parts), or both. Composite
        // geometry is a grouping primitive and emits no mesh itself.
        if let Some(geometry) = &node.geometry {
            validate_geometry(geometry, &node_path)?;
            if let Geometry::Composite { parts } = geometry {
                // The composite node name (when present) is a path segment for its
                // children, just like a pure group. Unnamed composites keep the
                // parent path; duplicate leaf names across siblings then surface as
                // DuplicatePartPath, prompting authors to name their groups.
                let mut composite_segments = segments.to_vec();
                if let Some(name) = &node.name {
                    composite_segments.push(name.clone());
                }
                for part in parts {
                    self.visit(
                        part,
                        matrix,
                        effective_material,
                        &composite_segments,
                        depth + 1,
                    )?;
                }
            } else {
                let part_name = match &node.name {
                    Some(name) => name.clone(),
                    None => {
                        let name = format!("part_{}", self.anonymous_parts);
                        self.anonymous_parts += 1;
                        name
                    }
                };
                self.push_part(
                    node,
                    &part_name,
                    segments,
                    &node_path,
                    matrix,
                    effective_material,
                )?;
                // A leaf with children acts as a group for them; include its name
                // in their paths so sibling subtrees stay disjoint.
                if !node.parts.is_empty() {
                    let mut child_segments = segments.to_vec();
                    child_segments.push(part_name);
                    for child in &node.parts {
                        self.visit(
                            child,
                            matrix,
                            effective_material,
                            &child_segments,
                            depth + 1,
                        )?;
                    }
                }
            }
        } else if node.parts.is_empty() {
            return Err(ModelError::EmptyNode { path: node_path });
        }

        // Pure groups recurse here. A composite node may also carry sibling parts
        // in `node.parts` (in addition to children inside the composite geometry),
        // so its name becomes a path segment for those siblings too. Leaf-with-
        // children nodes were already handled above and do not match this branch.
        let is_group = node.geometry.is_none()
            || matches!(node.geometry.as_ref(), Some(Geometry::Composite { .. }));
        if is_group {
            let mut child_segments = segments.to_vec();
            if let Some(name) = &node.name {
                child_segments.push(name.clone());
            }
            for child in &node.parts {
                self.visit(
                    child,
                    matrix,
                    effective_material,
                    &child_segments,
                    depth + 1,
                )?;
            }
        }
        Ok(())
    }

    fn path_for(&self, segments: &[String]) -> String {
        if segments.is_empty() {
            self.model_id.clone()
        } else {
            format!("{}/{}", self.model_id, segments.join("/"))
        }
    }

    /// Generate the leaf mesh, bake parent/child transforms into vertices and
    /// inverse-transpose-transform normals, then append the part if all budgets and
    /// name/path uniqueness checks pass.
    fn push_part(
        &mut self,
        node: &ModelNode,
        part_name: &str,
        segments: &[String],
        node_path: &str,
        matrix: Mat4,
        material: &Material,
    ) -> Result<(), ModelError> {
        // This arm only runs for non-composite geometry (the caller matched it);
        // pull geometry/motion from the node to keep the argument list bounded.
        let Some(geometry) = node.geometry.as_ref() else {
            return Err(ModelError::internal_mesh(
                node_path,
                "leaf part reached without geometry",
            ));
        };
        if self.parts.len() >= MAX_PARTS {
            return Err(ModelError::TooManyParts {
                count: self.parts.len() + 1,
                max: MAX_PARTS,
            });
        }
        let mut mesh = generate_geometry_mesh(geometry, node_path)?;
        if mesh.vertex_count() > MAX_VERTICES_PER_PART {
            return Err(ModelError::PartVertexBudgetExceeded {
                path: part_name.to_owned(),
                count: mesh.vertex_count(),
                max: MAX_VERTICES_PER_PART,
            });
        }
        let next_total = self.vertex_count + mesh.vertex_count();
        if next_total > MAX_VERTICES_PER_MODEL {
            return Err(ModelError::ModelVertexBudgetExceeded {
                count: next_total,
                max: MAX_VERTICES_PER_MODEL,
            });
        }
        // Per-frame animation cost is separate from one-time generation cost:
        // cap the vertices the renderer will rewrite every tick.
        let wave_terms = if node.motion.is_empty() {
            None
        } else {
            Some(normalized_wave_terms(&node.motion))
        };
        let next_animated = self.animated_vertex_count + mesh.vertex_count();
        if wave_terms.is_some() && next_animated > MAX_ANIMATED_VERTICES_PER_MODEL {
            return Err(ModelError::AnimatedVertexBudgetExceeded {
                count: next_animated,
                max: MAX_ANIMATED_VERTICES_PER_MODEL,
            });
        }

        let normal_m = normal_matrix(matrix).ok_or_else(|| ModelError::InvalidValue {
            path: node_path.to_owned(),
            field: "transform",
            reason: "combined transform is singular or mirrors geometry (determinant <= 0)"
                .to_owned(),
        })?;
        for position in &mut mesh.positions {
            *position = transform_point(matrix, *position);
        }
        for normal in &mut mesh.normals {
            *normal = transform_normal(normal_m, *normal);
        }
        mesh.validate()
            .map_err(|reason| ModelError::internal_mesh(node_path, reason))?;

        let full_path = if segments.is_empty() {
            format!("{}/{}", self.model_id, part_name)
        } else {
            format!("{}/{}/{}", self.model_id, segments.join("/"), part_name)
        };
        if !self.used_paths.insert(full_path.clone()) {
            return Err(ModelError::DuplicatePartPath { path: full_path });
        }
        let Some(mesh_bounds) = Bounds::from_points(&mesh.positions) else {
            return Err(ModelError::internal_mesh(
                node_path,
                "mesh has no finite bounds",
            ));
        };

        self.vertex_count = next_total;
        self.triangle_count += mesh.triangle_count();
        if wave_terms.is_some() {
            self.animated_vertex_count = next_animated;
        }
        self.bounds = Some(match self.bounds {
            Some(bounds) => bounds.union(mesh_bounds),
            None => mesh_bounds,
        });
        self.parts.push(GeneratedPart {
            name: part_name.to_owned(),
            path: full_path,
            material: material.clone(),
            mesh,
            motion: wave_terms,
        });
        Ok(())
    }
}

struct MeshBuilder {
    mesh: MeshData,
}

impl MeshBuilder {
    fn new() -> Self {
        Self {
            mesh: MeshData {
                positions: Vec::new(),
                normals: Vec::new(),
                uvs: Vec::new(),
                indices: Vec::new(),
            },
        }
    }

    fn vertex(&mut self, position: [f32; 3], normal: [f32; 3], uv: [f32; 2]) -> u32 {
        let index = self.mesh.positions.len();
        self.mesh.positions.push(position);
        self.mesh.normals.push(normal);
        self.mesh.uvs.push(uv);
        // Generation budgets cap vertex count well below u32::MAX.
        index as u32
    }

    fn triangle(&mut self, a: u32, b: u32, c: u32) {
        self.mesh.indices.push(a);
        self.mesh.indices.push(b);
        self.mesh.indices.push(c);
    }

    /// Add a CCW quad from four corners given in outward-view order. The normal is
    /// derived from the first three corners so the winding and normal can never
    /// disagree by construction. Faces are flat-shaded (4 split vertices).
    fn quad(&mut self, corners: [[f32; 3]; 4], uvs: [[f32; 2]; 4]) {
        let normal = normalize(cross(
            subtract(corners[1], corners[0]),
            subtract(corners[2], corners[0]),
        ));
        let base = self.mesh.positions.len() as u32;
        for (position, uv) in corners.iter().zip(uvs.iter()) {
            self.vertex(*position, normal, *uv);
        }
        self.triangle(base, base + 1, base + 2);
        self.triangle(base, base + 2, base + 3);
    }
}

/// Generate one primitive in local node space.
fn generate_geometry_mesh(geometry: &Geometry, path: &str) -> Result<MeshData, ModelError> {
    let mesh = match geometry {
        Geometry::Cuboid { size } => mesh_cuboid(*size),
        Geometry::Cylinder {
            radius,
            height,
            segments,
        } => mesh_cylinder(*radius, *height, *segments),
        Geometry::UvSphere {
            radius,
            segments,
            rings,
        } => mesh_uv_sphere(*radius, *segments, *rings),
        Geometry::Heightfield {
            size,
            segments,
            height,
            seed,
            falloff,
        } => mesh_heightfield(*size, *segments, *height, *seed, *falloff),
        // Composite is flattened by `visit`; reaching this arm is a bug in the
        // dispatcher, reported through the structured internal error.
        Geometry::Composite { .. } => {
            return Err(ModelError::internal_mesh(
                path,
                "composite geometry reached a leaf mesh builder",
            ));
        }
    };
    Ok(mesh)
}

// Cuboid: six faces, 4 flat-shaded vertices each. Corners are listed CCW as seen
// from outside; +X/-X/+Y/-Y/+Z/-Z validated by unit tests.
fn mesh_cuboid(size: [f64; 3]) -> MeshData {
    let hx = (size[0] * 0.5) as f32;
    let hy = (size[1] * 0.5) as f32;
    let hz = (size[2] * 0.5) as f32;
    let mut builder = MeshBuilder::new();
    let uv = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];

    builder.quad(
        [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]],
        uv,
    );
    builder.quad(
        [
            [-hx, -hy, -hz],
            [-hx, -hy, hz],
            [-hx, hy, hz],
            [-hx, hy, -hz],
        ],
        uv,
    );
    builder.quad(
        [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]],
        uv,
    );
    builder.quad(
        [
            [-hx, -hy, -hz],
            [hx, -hy, -hz],
            [hx, -hy, hz],
            [-hx, -hy, hz],
        ],
        uv,
    );
    builder.quad(
        [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]],
        uv,
    );
    builder.quad(
        [
            [hx, -hy, -hz],
            [-hx, -hy, -hz],
            [-hx, hy, -hz],
            [hx, hy, -hz],
        ],
        uv,
    );
    builder.mesh
}

// Cylinder: smooth side quads with a duplicated UV seam column + flat caps whose
// normals are exactly +/-Y. Angle 0 points at +Z; increasing angle goes toward +X.
fn mesh_cylinder(radius: f64, height: f64, segments: u32) -> MeshData {
    let r = radius as f32;
    let half_height = (height * 0.5) as f32;
    let segment_count = segments.max(3);
    let mut builder = MeshBuilder::new();

    // Side: columns 0..=segments (duplicate seam for u=1).
    let side_base = builder.mesh.positions.len() as u32;
    for column in 0..=segment_count {
        let t = column as f32 / segment_count as f32;
        let angle = t * 2.0 * PI;
        let (sin, cos) = angle.sin_cos();
        let normal = [sin, 0.0, cos];
        builder.vertex([r * sin, -half_height, r * cos], normal, [t, 0.0]);
        builder.vertex([r * sin, half_height, r * cos], normal, [t, 1.0]);
    }
    for column in 0..segment_count {
        let bottom = side_base + column * 2;
        let top = bottom + 1;
        let next_bottom = bottom + 2;
        let next_top = bottom + 3;
        // (bottom, next-bottom, top) / (next-bottom, next-top, top) = outward.
        builder.triangle(bottom, next_bottom, top);
        builder.triangle(next_bottom, next_top, top);
    }

    // Top cap: center, c, c+1 is CCW as seen from +Y.
    let top_center = builder.vertex([0.0, half_height, 0.0], [0.0, 1.0, 0.0], [0.5, 0.5]);
    let top_ring_base = builder.mesh.positions.len() as u32;
    for column in 0..segment_count {
        let angle = column as f32 / segment_count as f32 * 2.0 * PI;
        let (sin, cos) = angle.sin_cos();
        builder.vertex(
            [r * sin, half_height, r * cos],
            [0.0, 1.0, 0.0],
            [0.5 + 0.5 * sin, 0.5 + 0.5 * cos],
        );
    }
    for column in 0..segment_count {
        let current = top_ring_base + column;
        let next = top_ring_base + (column + 1) % segment_count;
        builder.triangle(top_center, current, next);
    }

    // Bottom cap: reverse winding for outward -Y.
    let bottom_center = builder.vertex([0.0, -half_height, 0.0], [0.0, -1.0, 0.0], [0.5, 0.5]);
    let bottom_ring_base = builder.mesh.positions.len() as u32;
    for column in 0..segment_count {
        let angle = column as f32 / segment_count as f32 * 2.0 * PI;
        let (sin, cos) = angle.sin_cos();
        builder.vertex(
            [r * sin, -half_height, r * cos],
            [0.0, -1.0, 0.0],
            [0.5 + 0.5 * sin, 0.5 - 0.5 * cos],
        );
    }
    for column in 0..segment_count {
        let current = bottom_ring_base + column;
        let next = bottom_ring_base + (column + 1) % segment_count;
        builder.triangle(bottom_center, next, current);
    }

    builder.mesh
}

// UV sphere: latitude rows top (phi=0, +Y) to bottom (phi=PI, -Y) and longitude
// columns 0..=segments with a duplicated UV seam. Normals are exactly the
// normalized position, so smooth shading is independent of tessellation. Triangle
// fans at the poles avoid degenerate quads while keeping a full pole row for UVs.
fn mesh_uv_sphere(radius: f64, segments: u32, rings: u32) -> MeshData {
    let r = radius as f32;
    let segment_count = segments.max(3);
    let ring_count = rings.max(2);
    let mut builder = MeshBuilder::new();

    for ring in 0..=ring_count {
        let v = ring as f32 / ring_count as f32;
        let phi = v * PI;
        let (sin_phi, cos_phi) = phi.sin_cos();
        for column in 0..=segment_count {
            let u = column as f32 / segment_count as f32;
            let angle = u * 2.0 * PI;
            let (sin_angle, cos_angle) = angle.sin_cos();
            let normal = [sin_phi * sin_angle, cos_phi, sin_phi * cos_angle];
            builder.vertex(
                [r * normal[0], r * normal[1], r * normal[2]],
                normal,
                [u, v],
            );
        }
    }

    let columns = segment_count + 1;
    let index_at = |ring: u32, column: u32| -> u32 { ring * columns + column };

    // Top pole fan: only the first pole vertex is referenced; the rest of the row
    // preserves a complete latitude line for UV addressing.
    let top = index_at(0, 0);
    for column in 0..segment_count {
        builder.triangle(top, index_at(1, column), index_at(1, column + 1));
    }

    // Middle quads: (a, b, c) + (c, b, d) with a=top-left, b=bottom-left,
    // c=top-right, d=bottom-right, both CCW outward. The second triangle's winding
    // was derived from (b-c)x(d-c), not assumed from the first.
    for ring in 1..ring_count.saturating_sub(1) {
        for column in 0..segment_count {
            let a = index_at(ring, column);
            let b = index_at(ring + 1, column);
            let c = index_at(ring, column + 1);
            let d = index_at(ring + 1, column + 1);
            builder.triangle(a, b, c);
            builder.triangle(c, b, d);
        }
    }

    // Bottom pole fan.
    let bottom = index_at(ring_count, 0);
    let last_ring = ring_count - 1;
    for column in 0..segment_count {
        builder.triangle(
            index_at(last_ring, column),
            bottom,
            index_at(last_ring, column + 1),
        );
    }

    builder.mesh
}

// Heightfield: single-sided top surface over a centered XZ rectangle. Center
// heights come from three seeded sine/cosine layers in f64; radial falloff
// smoothsteps to exactly zero at the rectangle edge. Normals are computed by
// central differences of the same analytic function (not per-face averaging), so
// adjacent cells share a smooth normal.
fn mesh_heightfield(
    size: [f64; 2],
    segments: [u32; 2],
    amplitude: f64,
    seed: u64,
    falloff: HeightFalloff,
) -> MeshData {
    let width = size[0];
    let depth = size[1];
    let columns = segments[0].max(1);
    let rows = segments[1].max(1);
    let mut builder = MeshBuilder::new();

    for row in 0..=rows {
        let v = row as f32 / rows as f32;
        let z = -depth * 0.5 + depth * (row as f64 / rows as f64);
        for column in 0..=columns {
            let u = column as f32 / columns as f32;
            let x = -width * 0.5 + width * (column as f64 / columns as f64);
            let (y, dh_dx, dh_dz) =
                height_and_gradient(x, z, width, depth, amplitude, seed, falloff);
            // y = h(x,z): tangent_x x tangent_z points down, so negate the
            // gradient for the outward/upward normal. The analytic derivative is
            // exact, including at radial edges where the falloff slope is zero.
            let normal = normalize([(-dh_dx) as f32, 1.0, (-dh_dz) as f32]);
            builder.vertex([x as f32, y as f32, z as f32], normal, [u, v]);
        }
    }

    let stride = columns + 1;
    for row in 0..rows {
        for column in 0..columns {
            let a = row * stride + column;
            let b = a + 1;
            let c = a + stride;
            let d = c + 1;
            // At a flat patch, (a,c,b) has +Y normal; (b,c,d) likewise.
            builder.triangle(a, c, b);
            builder.triangle(b, c, d);
        }
    }
    builder.mesh
}

/// Analytic height + partial derivatives. Used for both position and normal, so
/// normals are exact (no finite-difference epsilon) and remain stable at the radial
/// falloff boundary where the taper slope is exactly zero.
fn height_and_gradient(
    x: f64,
    z: f64,
    width: f64,
    depth: f64,
    amplitude: f64,
    seed: u64,
    falloff: HeightFalloff,
) -> (f64, f64, f64) {
    let s = seed as f64;
    let a = x * 0.55 + s * 0.001_3;
    let b = z * 0.47 - s * 0.001_7;
    let c = x * 0.21 + z * 0.33 + s * 0.002_1;
    let d = x * 0.93 - z * 0.71 + s * 0.003_7;
    let wave = 0.52 * (a.sin() * b.cos()) + 0.30 * c.sin() + 0.18 * d.cos();
    let dw_dx = 0.52 * 0.55 * a.cos() * b.cos() + 0.30 * 0.21 * c.cos() - 0.18 * 0.93 * d.sin();
    let dw_dz = -0.52 * 0.47 * a.sin() * b.sin() + 0.30 * 0.33 * c.cos() + 0.18 * 0.71 * d.sin();

    match falloff {
        HeightFalloff::None => (wave * amplitude, dw_dx * amplitude, dw_dz * amplitude),
        HeightFalloff::Radial => {
            let half_width = width * 0.5;
            let half_depth = depth * 0.5;
            let nx = x / half_width;
            let nz = z / half_depth;
            let radius = (nx * nx + nz * nz).sqrt();
            // Outside the ellipse the surface is clamped to y=0; the smoothstep has
            // zero value and zero slope there, so the normal is exactly +Y.
            if radius >= 1.0 {
                return (0.0, 0.0, 0.0);
            }
            let t = 1.0 - radius;
            let taper = t * t * (3.0 - 2.0 * t);
            // d(taper)/dr = -6r(1-r); chain rule through nx, nz.
            let d_taper_dr = -6.0 * radius * (1.0 - radius);
            let (dr_dx, dr_dz) = if radius > 1.0e-12 {
                (nx / (radius * half_width), nz / (radius * half_depth))
            } else {
                (0.0, 0.0)
            };
            let d_taper_dx = d_taper_dr * dr_dx;
            let d_taper_dz = d_taper_dr * dr_dz;
            let height = amplitude * wave * taper;
            let dh_dx = amplitude * (dw_dx * taper + wave * d_taper_dx);
            let dh_dz = amplitude * (dw_dz * taper + wave * d_taper_dz);
            (height, dh_dx, dh_dz)
        }
    }
}

/// Runtime heading helper re-exported for the renderer adapter. The root entity
/// rotates geometry around the authored bounds center; translation is recomputed
/// as center + offset - R*center so the entity's visual center stays at
/// center + offset while heading changes.
pub fn heading_rotation_point(heading_deg: f32, point: [f32; 3]) -> [f32; 3] {
    rotate_y_deg(heading_deg, point)
}
