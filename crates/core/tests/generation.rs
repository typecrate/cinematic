// Geometry-generation integration tests. These use only the public crate API so
// they pin the same contract cinematic-bevy consumes. Each assertion is an exact
// count/value (within f32 epsilon where trig is involved); no smoke checks.
use cinematic_core::error::ModelError;
use cinematic_core::{
    Geometry, HeightFalloff, Material, MeshData, ModelCatalog, ModelFile, ModelNode, Transform,
    generate_model,
};

fn root_node(geometry: Geometry) -> ModelNode {
    ModelNode {
        geometry: Some(geometry),
        ..Default::default()
    }
}

fn model(id: &str, node: ModelNode) -> ModelFile {
    ModelFile {
        schema: "cinematic.model/v1".to_owned(),
        id: id.to_owned(),
        name: "Test Model".to_owned(),
        group: None,
        description: None,
        root: node,
        cutscene: None,
    }
}

fn one_part(file: &ModelFile) -> cinematic_core::GeneratedPart {
    let generated = generate_model(file).expect("model should generate");
    assert_eq!(generated.parts.len(), 1);
    generated.parts.into_iter().next().unwrap()
}

fn center_of(positions: &[[f32; 3]]) -> [f32; 3] {
    let min = positions.iter().fold([f32::INFINITY; 3], |mut min, p| {
        for axis in 0..3 {
            min[axis] = min[axis].min(p[axis]);
        }
        min
    });
    let max = positions.iter().fold([f32::NEG_INFINITY; 3], |mut max, p| {
        for axis in 0..3 {
            max[axis] = max[axis].max(p[axis]);
        }
        max
    });
    [
        (min[0] + max[0]) * 0.5,
        (min[1] + max[1]) * 0.5,
        (min[2] + max[2]) * 0.5,
    ]
}

fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn assert_close(actual: [f32; 3], expected: [f32; 3], tolerance: f32) {
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected[axis]).abs() <= tolerance,
            "axis {axis}: {actual:?} != {expected:?}"
        );
    }
}

/// Every triangle must be CCW when viewed from the side its supplied (core-
/// generated) vertex normal points toward. For smooth primitives this is a dot
/// product > 0 rather than == 1 because a vertex normal is shared across faces.
fn assert_ccw_outward(mesh: &MeshData) {
    for (triangle, indices) in mesh.indices.as_chunks::<3>().0.iter().enumerate() {
        let p0 = mesh.positions[indices[0] as usize];
        let p1 = mesh.positions[indices[1] as usize];
        let p2 = mesh.positions[indices[2] as usize];
        let geometric = cross(sub(p1, p0), sub(p2, p0));
        let normal = mesh.normals[indices[0] as usize];
        let alignment = dot(geometric, normal);
        assert!(
            alignment > 0.0,
            "triangle {triangle} winding disagrees with normal (dot {alignment})"
        );
    }
}

#[test]
fn cuboid_has_exact_counts_faces_normals_and_bounds() {
    let file = model(
        "test.cube",
        root_node(Geometry::Cuboid {
            size: [2.0, 4.0, 6.0],
        }),
    );
    let part = one_part(&file);

    // 4 split vertices per face, 2 triangles per face.
    assert_eq!(part.mesh.vertex_count(), 24);
    assert_eq!(part.mesh.triangle_count(), 12);
    assert_eq!(part.mesh.indices.len(), 36);

    // Six faces appear as runs of four identical normals, in +X,-X,+Y,-Y,+Z,-Z
    // order (the order in mesh_cuboid). This pins flat shading.
    let expected_normals = [
        [1.0, 0.0, 0.0],
        [-1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, -1.0, 0.0],
        [0.0, 0.0, 1.0],
        [0.0, 0.0, -1.0],
    ];
    for (face, expected) in expected_normals.iter().enumerate() {
        for vertex in 0..4 {
            assert_eq!(part.mesh.normals[face * 4 + vertex], *expected);
        }
    }
    assert_ccw_outward(&part.mesh);

    let generated = generate_model(&file).unwrap();
    assert_eq!(generated.vertex_count, 24);
    assert_eq!(generated.triangle_count, 12);
    assert_eq!(generated.bounds.min, [-1.0, -2.0, -3.0]);
    assert_eq!(generated.bounds.max, [1.0, 2.0, 3.0]);
    assert_eq!(generated.bounds.center(), [0.0, 0.0, 0.0]);
    assert_eq!(generated.parts[0].path, "test.cube/part_0");
    assert_eq!(generated.group, "test");
    assert!(generated.controllable);
    part.mesh.validate().unwrap();
}

#[test]
fn cylinder_has_exact_counts_and_cap_normals() {
    let file = model(
        "test.cylinder",
        root_node(Geometry::Cylinder {
            radius: 1.5,
            height: 4.0,
            segments: 16,
        }),
    );
    let part = one_part(&file);

    // 2*(segments+1) side + 2*(segments+1) cap vertices; 2*segments side + 2*segments cap triangles.
    assert_eq!(part.mesh.vertex_count(), 68);
    assert_eq!(part.mesh.triangle_count(), 64);
    assert_ccw_outward(&part.mesh);
    part.mesh.validate().unwrap();

    let generated = generate_model(&file).unwrap();
    assert_eq!(generated.bounds.min, [-1.5, -2.0, -1.5]);
    assert_eq!(generated.bounds.max, [1.5, 2.0, 1.5]);

    // Side normals are radial (y == 0); cap normals are exactly +/-Y.
    let mut top_caps = 0;
    let mut bottom_caps = 0;
    for normal in &part.mesh.normals {
        if normal[1] == 1.0 {
            top_caps += 1;
        } else if normal[1] == -1.0 {
            bottom_caps += 1;
        } else {
            assert_eq!(normal[1], 0.0);
            assert!((normal[0] * normal[0] + normal[2] * normal[2] - 1.0).abs() < 1.0e-6);
        }
    }
    // center + full ring per cap (we do not duplicate the seam there).
    assert_eq!(top_caps, 17);
    assert_eq!(bottom_caps, 17);
}

#[test]
fn uv_sphere_has_exact_counts_unit_normals_and_uv_range() {
    let file = model(
        "test.sphere",
        root_node(Geometry::UvSphere {
            radius: 2.0,
            segments: 16,
            rings: 8,
        }),
    );
    let part = one_part(&file);

    // (rings+1)*(segments+1) vertices; 2*segments*(rings-1) non-degenerate triangles.
    assert_eq!(part.mesh.vertex_count(), 153);
    assert_eq!(part.mesh.triangle_count(), 224);
    assert_ccw_outward(&part.mesh);
    part.mesh.validate().unwrap();

    for (vertex, normal) in part.mesh.normals.iter().enumerate() {
        let length = dot(*normal, *normal).sqrt();
        assert!(
            (length - 1.0).abs() < 1.0e-5,
            "vertex {vertex} normal len {length}"
        );
        // Sphere normals are exactly the normalized local position * radius.
        assert_close(
            part.mesh.positions[vertex],
            [normal[0] * 2.0, normal[1] * 2.0, normal[2] * 2.0],
            1.0e-5,
        );
        let uv = part.mesh.uvs[vertex];
        assert!((0.0..=1.0).contains(&uv[0]));
        assert!((0.0..=1.0).contains(&uv[1]));
    }

    let generated = generate_model(&file).unwrap();
    assert_close(generated.bounds.min, [-2.0, -2.0, -2.0], 1.0e-5);
    assert_close(generated.bounds.max, [2.0, 2.0, 2.0], 1.0e-5);
}

#[test]
fn heightfield_has_exact_counts_radial_zero_edges_and_is_deterministic() {
    let geometry = Geometry::Heightfield {
        size: [10.0, 8.0],
        segments: [8, 6],
        height: 2.0,
        seed: 1337,
        falloff: HeightFalloff::Radial,
    };
    let file = model("test.island", root_node(geometry.clone()));
    let part = one_part(&file);

    // (segments_x+1)*(segments_z+1); 2*segments_x*segments_z triangles.
    assert_eq!(part.mesh.vertex_count(), 63);
    assert_eq!(part.mesh.triangle_count(), 96);
    assert_ccw_outward(&part.mesh);
    part.mesh.validate().unwrap();

    // Radial falloff is exactly zero at the rectangular edge and the normals are
    // upward there, not tilted/NaN from central differences crossing the edge.
    for (vertex, position) in part.mesh.positions.iter().enumerate() {
        let on_edge = position[0].abs() == 5.0 || position[2].abs() == 4.0;
        if on_edge {
            assert_eq!(position[1], 0.0, "edge vertex {vertex} height");
            // Analytic derivatives make the radial-edge normal exactly +Y.
            assert_close(part.mesh.normals[vertex], [0.0, 1.0, 0.0], 1.0e-6);
        }
    }
    // The center is raised/lowered by the authored amplitude; it must not be flat.
    let center_vertex = 3 * 9 + 4;
    assert!(part.mesh.positions[center_vertex][1] != 0.0);

    // No RNG: generating twice is byte-for-byte equal.
    let second = generate_model(&file).unwrap();
    assert_eq!(second.parts[0].mesh, part.mesh);
    assert_eq!(second.bounds, generate_model(&file).unwrap().bounds);

    // Without falloff the edge is no longer forced to y=0.
    let flat_file = model(
        "test.plateau",
        root_node(Geometry::Heightfield {
            size: [10.0, 8.0],
            segments: [8, 6],
            height: 2.0,
            seed: 1337,
            falloff: HeightFalloff::None,
        }),
    );
    let flat_part = one_part(&flat_file);
    assert!(
        flat_part
            .mesh
            .positions
            .iter()
            .any(|position| position[0].abs() == 5.0 && position[1] != 0.0)
    );
}

#[test]
fn cuboid_transform_rotates_and_translates_bounds() {
    let node = ModelNode {
        name: Some("rotated".to_owned()),
        geometry: Some(Geometry::Cuboid {
            size: [1.0, 2.0, 1.0],
        }),
        transform: Some(Transform {
            translation: [2.0, 0.0, 0.0],
            // +90° about Y maps +Z to +X and +X to -Z.
            rotation_deg: [0.0, 90.0, 0.0],
            scale: [1.0, 1.0, 1.0],
        }),
        ..Default::default()
    };
    let file = model("test.placed", node);
    let generated = generate_model(&file).unwrap();
    let part = &generated.parts[0];

    assert_eq!(part.path, "test.placed/rotated");
    // X extent becomes the former Z extent (1), Z extent the former X (1).
    assert_close(generated.bounds.min, [1.5, -1.0, -0.5], 1.0e-5);
    assert_close(generated.bounds.max, [2.5, 1.0, 0.5], 1.0e-5);
    assert_close(generated.bounds.center(), [2.0, 0.0, 0.0], 1.0e-5);
    assert_ccw_outward(&part.mesh);

    // First quadr's local +X face normal rotated +90° about Y becomes -Z.
    assert_close(part.mesh.normals[0], [0.0, 0.0, -1.0], 1.0e-5);
}

#[test]
fn non_uniform_scale_uses_inverse_transpose_for_normals() {
    let node = ModelNode {
        geometry: Some(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
        transform: Some(Transform {
            translation: [0.0, 0.0, 0.0],
            rotation_deg: [0.0, 0.0, 45.0],
            scale: [2.0, 1.0, 1.0],
        }),
        ..Default::default()
    };
    let file = model("test.stretched", node);
    let part = one_part(&file);

    // local +X normal, scaled by S^-1 (1/2,1,1), then rotated 45° about Z:
    // (0.5,0,0) -> (0.35355339,0.35355339,0). Normalized: (0.7071,0.7071,0).
    // A naive linear transform would have produced (0.7071,0,0), so this value is
    // the anti-regression assertion for inverse-transpose normal handling.
    assert_close(
        part.mesh.normals[0],
        [0.707_106_77, 0.707_106_77, 0.0],
        1.0e-5,
    );
    assert_ccw_outward(&part.mesh);
    part.mesh.validate().unwrap();
}

#[test]
fn nested_composites_flatten_and_inherit_material_and_transform() {
    let red = Material {
        base_color: [0.9, 0.1, 0.05, 1.0],
        roughness: 0.4,
        metallic: 0.2,
        emissive: [0.0, 0.0, 0.0],
    };
    // root (red, translated +1 in X) -> pure group "rig" (translated +1 in Z)
    //   -> part "left" (own blue material) and composite geometry "bundle"
    //      -> part "right" (inherits the group/root red).
    let blue = Material {
        base_color: [0.05, 0.2, 0.9, 1.0],
        roughness: 0.2,
        metallic: 0.8,
        emissive: [0.1, 0.1, 0.4],
    };
    let root = ModelNode {
        material: Some(red.clone()),
        transform: Some(Transform {
            translation: [1.0, 0.0, 0.0],
            ..Default::default()
        }),
        parts: vec![ModelNode {
            name: Some("rig".to_owned()),
            transform: Some(Transform {
                translation: [0.0, 0.0, 1.0],
                ..Default::default()
            }),
            parts: vec![
                ModelNode {
                    name: Some("left".to_owned()),
                    geometry: Some(Geometry::Cuboid {
                        size: [1.0, 1.0, 1.0],
                    }),
                    material: Some(blue.clone()),
                    ..Default::default()
                },
                ModelNode {
                    name: Some("bundle".to_owned()),
                    geometry: Some(Geometry::Composite {
                        parts: vec![ModelNode {
                            name: Some("right".to_owned()),
                            geometry: Some(Geometry::Cuboid {
                                size: [1.0, 1.0, 1.0],
                            }),
                            transform: Some(Transform {
                                translation: [0.0, 2.0, 0.0],
                                ..Default::default()
                            }),
                            ..Default::default()
                        }],
                    }),
                    ..Default::default()
                },
            ],
            ..Default::default()
        }],
        ..Default::default()
    };
    let file = model("test.rig", root);
    let generated = generate_model(&file).unwrap();

    assert_eq!(generated.part_count(), 2);
    // Traversal order is authored order: left leaf, then composite right leaf.
    let left = &generated.parts[0];
    let right = &generated.parts[1];
    assert_eq!(left.name, "left");
    assert_eq!(left.path, "test.rig/rig/left");
    assert_eq!(left.material, blue);
    assert_eq!(right.name, "right");
    assert_eq!(right.path, "test.rig/rig/bundle/right");
    assert_eq!(right.material, red);
    // left: root(+1X) * rig(+1Z) => center [1,0,1].
    assert_close(center_of(&left.mesh.positions), [1.0, 0.0, 1.0], 1.0e-6);
    // right: root(+1X) * rig(+1Z) * bundle(0) * right(+2Y) => [1,2,1].
    assert_close(center_of(&right.mesh.positions), [1.0, 2.0, 1.0], 1.0e-6);
    assert_eq!(generated.vertex_count, 48);
    assert_eq!(generated.triangle_count, 24);
}

#[test]
fn invalid_geometry_dimensions_and_segments_are_rejected() {
    let cases = [
        (
            Geometry::Cuboid {
                size: [-1.0, 1.0, 1.0],
            },
            "geometry.size",
        ),
        (
            Geometry::Cylinder {
                radius: 0.0,
                height: 1.0,
                segments: 8,
            },
            "geometry.radius",
        ),
        (
            Geometry::Cylinder {
                radius: 1.0,
                height: 0.0,
                segments: 8,
            },
            "geometry.height",
        ),
        (
            Geometry::Cylinder {
                radius: 1.0,
                height: 1.0,
                segments: 2,
            },
            "geometry.segments",
        ),
        (
            Geometry::UvSphere {
                radius: 1.0,
                segments: 8,
                rings: 1,
            },
            "geometry.rings",
        ),
        (
            Geometry::Heightfield {
                size: [1.0, 1.0],
                segments: [0, 4],
                height: 1.0,
                seed: 1,
                falloff: HeightFalloff::None,
            },
            "geometry.segments",
        ),
        (
            Geometry::Heightfield {
                size: [1.0, 1.0],
                segments: [4, 4],
                height: 0.0,
                seed: 1,
                falloff: HeightFalloff::None,
            },
            "geometry.height",
        ),
    ];
    for (geometry, expected_field) in cases {
        let file = model("test.bad", root_node(geometry));
        let error = generate_model(&file).unwrap_err();
        match error {
            ModelError::InvalidValue { field, .. } => assert_eq!(field, expected_field),
            other => panic!("expected InvalidValue for {expected_field}, got {other:?}"),
        }
    }
}

#[test]
fn invalid_scale_and_non_finite_transforms_are_rejected() {
    let cases = [
        (
            Transform {
                scale: [0.0, 1.0, 1.0],
                ..Default::default()
            },
            "transform.scale",
        ),
        (
            Transform {
                scale: [-1.0, 1.0, 1.0],
                ..Default::default()
            },
            "transform.scale",
        ),
        (
            Transform {
                scale: [1.0, f64::NAN, 1.0],
                ..Default::default()
            },
            "transform.scale",
        ),
        (
            Transform {
                translation: [f64::INFINITY, 0.0, 0.0],
                ..Default::default()
            },
            "transform.translation",
        ),
        (
            Transform {
                rotation_deg: [0.0, f64::NAN, 0.0],
                ..Default::default()
            },
            "transform.rotation_deg",
        ),
    ];
    for (transform, expected_field) in cases {
        let node = ModelNode {
            geometry: Some(Geometry::Cuboid {
                size: [1.0, 1.0, 1.0],
            }),
            transform: Some(transform),
            ..Default::default()
        };
        let error = generate_model(&model("test.bad", node)).unwrap_err();
        match error {
            ModelError::InvalidValue { field, .. } => assert_eq!(field, expected_field),
            other => panic!("expected InvalidValue for {expected_field}, got {other:?}"),
        }
    }
}

#[test]
fn invalid_material_is_rejected() {
    let node = ModelNode {
        geometry: Some(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
        material: Some(Material {
            base_color: [1.2, 0.0, 0.0, 1.0],
            ..Default::default()
        }),
        ..Default::default()
    };
    let error = generate_model(&model("test.bad", node)).unwrap_err();
    assert!(matches!(
        error,
        ModelError::InvalidValue {
            field: "material.base_color",
            ..
        }
    ));

    let node = ModelNode {
        geometry: Some(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
        material: Some(Material {
            roughness: -0.1,
            ..Default::default()
        }),
        ..Default::default()
    };
    let error = generate_model(&model("test.bad", node)).unwrap_err();
    assert!(matches!(
        error,
        ModelError::InvalidValue {
            field: "material.roughness",
            ..
        }
    ));
}

#[test]
fn empty_nodes_duplicate_paths_and_duplicate_model_ids_are_rejected() {
    let empty = generate_model(&model("test.empty", ModelNode::default())).unwrap_err();
    assert!(matches!(empty, ModelError::EmptyNode { .. }));

    let duplicate_parts = ModelNode {
        parts: vec![
            ModelNode {
                name: Some("same".to_owned()),
                geometry: Some(Geometry::Cuboid {
                    size: [1.0, 1.0, 1.0],
                }),
                ..Default::default()
            },
            ModelNode {
                name: Some("same".to_owned()),
                geometry: Some(Geometry::Cuboid {
                    size: [1.0, 1.0, 1.0],
                }),
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let error = generate_model(&model("test.dup", duplicate_parts)).unwrap_err();
    assert_eq!(
        error,
        ModelError::DuplicatePartPath {
            path: "test.dup/same".to_owned()
        }
    );

    let mut catalog = ModelCatalog::new();
    let first = model(
        "test.same",
        root_node(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
    );
    catalog
        .load_json(&serde_json::to_string(&first).unwrap())
        .unwrap();
    let error = catalog
        .load_json(&serde_json::to_string(&first).unwrap())
        .unwrap_err();
    assert_eq!(
        error,
        ModelError::DuplicateModelId {
            id: "test.same".to_owned()
        }
    );
    assert_eq!(catalog.len(), 1);
}

#[test]
fn wrong_schema_invalid_id_and_header_errors_are_rejected() {
    let file = ModelFile {
        schema: "cinematic.model/v2".to_owned(),
        id: "test.x".to_owned(),
        name: "X".to_owned(),
        group: None,
        description: None,
        root: root_node(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
        cutscene: None,
    };
    assert_eq!(
        generate_model(&file).unwrap_err(),
        ModelError::WrongSchema {
            expected: "cinematic.model/v1",
            actual: "cinematic.model/v2".to_owned()
        }
    );

    let mut bad_id = file.clone();
    bad_id.schema = "cinematic.model/v1".to_owned();
    bad_id.id = "-bad".to_owned();
    assert!(matches!(
        generate_model(&bad_id).unwrap_err(),
        ModelError::InvalidModelId { .. }
    ));

    let mut bad_name = file.clone();
    bad_name.schema = "cinematic.model/v1".to_owned();
    bad_name.name = "   ".to_owned();
    assert!(matches!(
        generate_model(&bad_name).unwrap_err(),
        ModelError::InvalidModelName { .. }
    ));
}

#[test]
fn depth_limit_is_enforced() {
    // 18 nested groups exceeds MAX_DEPTH=16. Build from the inside out so the
    // deepest node is a valid leaf.
    let mut node = ModelNode {
        name: Some("leaf".to_owned()),
        geometry: Some(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
        ..Default::default()
    };
    for depth in 0..18 {
        node = ModelNode {
            name: Some(format!("group_{depth}")),
            parts: vec![node],
            ..Default::default()
        };
    }
    let error = generate_model(&model("test.deep", node)).unwrap_err();
    match error {
        ModelError::TooDeep { max, .. } => assert_eq!(max, 16),
        other => panic!("expected TooDeep, got {other:?}"),
    }
}

#[test]
fn heightfield_segments_resolution_cap_is_enforced_at_256() {
    // 257 is just over the wasm-safe cap.
    let file = model(
        "test.too-big",
        root_node(Geometry::Heightfield {
            size: [10.0, 10.0],
            segments: [257, 8],
            height: 1.0,
            seed: 1,
            falloff: HeightFalloff::None,
        }),
    );
    let error = generate_model(&file).unwrap_err();
    assert!(matches!(
        error,
        ModelError::InvalidValue {
            field: "geometry.segments",
            ..
        }
    ));
}

#[test]
fn explicit_group_override_is_used() {
    let mut file = model(
        "test.grouped",
        root_node(Geometry::Cuboid {
            size: [1.0, 1.0, 1.0],
        }),
    );
    file.group = Some("custom-group".to_owned());
    assert_eq!(generate_model(&file).unwrap().group, "custom-group");
}
