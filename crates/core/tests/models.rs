// Authored-model acceptance tests. All four models are compiled into the test
// binary with include_str! — no filesystem access at runtime, no external assets,
// no parent-workspace dependency. Exact counts pin the generator contract, and the
// catalog/engine section proves every authored root is selectable + possessable.
use cinematic_core::{
    EngineState, Geometry, HeightFalloff, ModelCatalog, ModelFile, ModelNode, Transform,
    generate_model, parse_model_json,
};

const ISLE: &str = include_str!("../../../models/landscapes/tideglass-isle.json");
const SKIFF: &str = include_str!("../../../models/vehicles/sun-skiff.json");
const SPIRE: &str = include_str!("../../../models/architecture/relay-spire.json");
const GROVE: &str = include_str!("../../../models/landscapes/crystal-grove.json");
const SCHEMA: &str = include_str!("../../../models/schema.json");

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

fn assert_mesh_invariants(model: &cinematic_core::GeneratedModel) {
    for part in &model.parts {
        part.mesh
            .validate()
            .unwrap_or_else(|error| panic!("{} invalid: {error}", part.path));
        for indices in part.mesh.indices.as_chunks::<3>().0 {
            let p0 = part.mesh.positions[indices[0] as usize];
            let p1 = part.mesh.positions[indices[1] as usize];
            let p2 = part.mesh.positions[indices[2] as usize];
            let normal = part.mesh.normals[indices[0] as usize];
            assert!(
                dot(cross(sub(p1, p0), sub(p2, p0)), normal) > 0.0,
                "{} has a clockwise triangle",
                part.path
            );
        }
    }
}

#[test]
fn schema_document_is_draft_2020_12_and_requires_model_v1_header() {
    let schema: serde_json::Value = serde_json::from_str(SCHEMA).unwrap();
    assert_eq!(
        schema["$schema"],
        "https://json-schema.org/draft/2020-12/schema"
    );
    assert_eq!(schema["title"], "Cinematic Engine Model v1");
    assert_eq!(
        schema["properties"]["schema"]["const"],
        "cinematic.model/v1"
    );
    assert_eq!(
        schema["required"],
        serde_json::json!(["schema", "id", "name", "root"])
    );
    let geometry_kinds = &schema["$defs"]["geometry"]["oneOf"];
    let kinds: Vec<&str> = geometry_kinds
        .as_array()
        .unwrap()
        .iter()
        .map(|branch| branch["properties"]["kind"]["const"].as_str().unwrap())
        .collect();
    assert_eq!(
        kinds,
        vec![
            "cuboid",
            "cylinder",
            "uv_sphere",
            "heightfield",
            "composite"
        ]
    );
}

#[test]
fn all_four_authored_models_parse_generate_and_fit_vertex_budget() {
    let isle = generate_model(&parse_model_json(ISLE).unwrap()).unwrap();
    let skiff = generate_model(&parse_model_json(SKIFF).unwrap()).unwrap();
    let spire = generate_model(&parse_model_json(SPIRE).unwrap()).unwrap();
    let grove = generate_model(&parse_model_json(GROVE).unwrap()).unwrap();

    // Exact metrics. Counts are derived from the authored segment values:
    //   heightfield: (sx+1)(sz+1) verts, 2*sx*sz tris
    //   cylinder:    4s+4 verts, 4s tris
    //   sphere:      (r+1)(s+1) verts, 2s(r-1) tris
    //   cuboid:      24 verts, 12 tris
    assert_eq!(
        (
            isle.id.as_str(),
            isle.group.as_str(),
            isle.part_count(),
            isle.vertex_count,
            isle.triangle_count
        ),
        ("landscape.tideglass-isle", "landscapes", 6, 3686, 6908)
    );
    assert_eq!(
        (
            skiff.id.as_str(),
            skiff.group.as_str(),
            skiff.part_count(),
            skiff.vertex_count,
            skiff.triangle_count
        ),
        ("vehicle.sun-skiff", "vehicles", 15, 949, 1148)
    );
    assert_eq!(
        (
            spire.id.as_str(),
            spire.group.as_str(),
            spire.part_count(),
            spire.vertex_count,
            spire.triangle_count
        ),
        ("architecture.relay-spire", "architecture", 15, 1537, 1888)
    );
    assert_eq!(
        (
            grove.id.as_str(),
            grove.group.as_str(),
            grove.part_count(),
            grove.vertex_count,
            grove.triangle_count
        ),
        ("landscape.crystal-grove", "landscapes", 12, 1185, 1764)
    );

    let total_vertices =
        isle.vertex_count + skiff.vertex_count + spire.vertex_count + grove.vertex_count;
    assert_eq!(total_vertices, 7_357);
    assert!(total_vertices < 60_000, "authored scene must stay modest");

    for model in [&isle, &skiff, &spire, &grove] {
        assert!(model.controllable, "{} must be possessable", model.id);
        assert!(model.bounds.radius() > 0.0);
        assert!(model.bounds.radius() < 100.0);
        assert_mesh_invariants(model);
    }

    // Placements are distinct and define a coherent shared scene (no model at the
    // exact origin by accident, no two centers coincident).
    let centers: Vec<[f32; 3]> = [&isle, &skiff, &spire, &grove]
        .iter()
        .map(|model| model.bounds.center())
        .collect();
    for (index, center) in centers.iter().enumerate() {
        for (other_index, other) in centers.iter().enumerate().skip(index + 1) {
            let distance = ((center[0] - other[0]).powi(2)
                + (center[1] - other[1]).powi(2)
                + (center[2] - other[2]).powi(2))
            .sqrt();
            assert!(
                distance > 5.0,
                "models {index}/{other_index} overlap (distance {distance})"
            );
        }
    }
}

#[test]
fn catalog_loads_all_models_and_every_root_is_selectable_and_possessable() {
    let mut catalog = ModelCatalog::new();
    catalog.load_json(ISLE).unwrap();
    catalog.load_json(SKIFF).unwrap();
    catalog.load_json(SPIRE).unwrap();
    catalog.load_json(GROVE).unwrap();
    assert_eq!(catalog.len(), 4);
    assert_eq!(
        catalog
            .models()
            .iter()
            .map(|model| model.group.as_str())
            .collect::<Vec<_>>(),
        vec!["landscapes", "vehicles", "architecture", "landscapes"]
    );

    let mut engine = EngineState::new();
    for json in [ISLE, SKIFF, SPIRE, GROVE] {
        engine.load_model_json(json).unwrap();
    }
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.entity_count, 4);
    for entity in &snapshot.entities {
        engine.select(&entity.id).unwrap();
        engine.take_control(&entity.id).unwrap();
        assert_eq!(engine.controlled_id(), Some(entity.id.as_str()));
        engine.release_control().unwrap();
    }
    engine.take_control("architecture.relay-spire").unwrap();
    engine.set_view("pov").unwrap();
    let before = engine
        .entity_summary("architecture.relay-spire")
        .unwrap()
        .position;
    engine.advance(
        0.25,
        cinematic_core::MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    let after = engine
        .entity_summary("architecture.relay-spire")
        .unwrap()
        .position;
    // Heading 0 faces +Z; 5 u/s for the clamped 250 ms tick. Compare the delta so
    // authored placement (bounds center) does not have to equal the root offset.
    for axis in 0..2 {
        assert!((after[axis] - before[axis]).abs() < 1.0e-4);
    }
    assert!((after[2] - before[2] - 1.25).abs() < 1.0e-4);
}

#[test]
fn composite_schema_surface_is_covered_by_authored_style_fixture() {
    // Authored models use pure groups and leaves; this fixture pins the composite
    // branch and `children` alias so third-party generators can rely on them.
    let file: ModelFile = parse_model_json(
        r#"{
          "schema": "cinematic.model/v1",
          "id": "test.composite",
          "name": "Composite Fixture",
          "root": {
            "transform": {"translation": [1.0, 0.0, 0.0]},
            "material": {"base_color": [0.2, 0.3, 0.4, 1.0]},
            "children": [
              {
                "name": "tower",
                "geometry": {
                  "kind": "composite",
                  "parts": [
                    {"name": "base", "geometry": {"kind": "cuboid", "size": [1, 1, 1]}},
                    {"name": "tip", "geometry": {"kind": "uv_sphere", "radius": 0.5, "segments": 8, "rings": 6},
                     "transform": {"translation": [0.0, 1.0, 0.0]}}
                  ]
                }
              }
            ]
          }
        }"#,
    )
    .unwrap();
    let model = generate_model(&file).unwrap();
    assert_eq!(model.part_count(), 2);
    assert_eq!(model.parts[0].path, "test.composite/tower/base");
    assert_eq!(model.parts[1].path, "test.composite/tower/tip");
    assert_eq!(model.parts[0].material.base_color, [0.2, 0.3, 0.4, 1.0]);
    assert_eq!(model.parts[1].material.base_color, [0.2, 0.3, 0.4, 1.0]);

    // The declared types are also constructible directly; this guards the public
    // schema surface used by Rust-side generators.
    let direct = ModelFile {
        schema: "cinematic.model/v1".to_owned(),
        id: "test.direct".to_owned(),
        name: "Direct".to_owned(),
        group: None,
        description: None,
        root: ModelNode {
            geometry: Some(Geometry::Heightfield {
                size: [4.0, 4.0],
                segments: [2, 2],
                height: 1.0,
                seed: 0,
                falloff: HeightFalloff::None,
            }),
            transform: Some(Transform::default()),
            ..Default::default()
        },
    };
    assert_eq!(generate_model(&direct).unwrap().vertex_count, 9);
}
