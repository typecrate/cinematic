// Authored-model acceptance tests. All five models are compiled into the test
// binary with include_str! — no filesystem access at runtime, no external assets,
// no parent-workspace dependency. Exact counts pin the generator contract, and the
// catalog/engine section proves every authored root is selectable + possessable.
//
// The scene documents live under `tests/fixtures/models/**` (moved out of the
// shipped `models/` tree by T70 when the visible procedural library was replaced):
// they are engine-format fixtures now, not user-facing catalog content. The
// `cinematic.model/v1` schema itself stays at `models/schema.json`.
use cinematic_core::{
    EngineState, Geometry, HeightFalloff, ModelCatalog, ModelFile, ModelNode, Transform,
    generate_model, parse_model_json,
};

const ISLE: &str = include_str!("fixtures/models/landscapes/tideglass-isle.json");
const SKIFF: &str = include_str!("fixtures/models/vehicles/sun-skiff.json");
const SPIRE: &str = include_str!("fixtures/models/architecture/relay-spire.json");
const GROVE: &str = include_str!("fixtures/models/landscapes/crystal-grove.json");
const BEACH: &str = include_str!("fixtures/models/landscapes/tidebreak-cove.json");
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
fn all_five_authored_models_parse_generate_and_fit_vertex_budget() {
    let isle = generate_model(&parse_model_json(ISLE).unwrap()).unwrap();
    let skiff = generate_model(&parse_model_json(SKIFF).unwrap()).unwrap();
    let spire = generate_model(&parse_model_json(SPIRE).unwrap()).unwrap();
    let grove = generate_model(&parse_model_json(GROVE).unwrap()).unwrap();
    let beach = generate_model(&parse_model_json(BEACH).unwrap()).unwrap();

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
    assert_eq!(
        (
            beach.id.as_str(),
            beach.group.as_str(),
            beach.part_count(),
            beach.vertex_count,
            beach.triangle_count
        ),
        ("landscape.tidebreak-cove", "landscapes", 20, 9168, 16884)
    );

    let legacy_vertices =
        isle.vertex_count + skiff.vertex_count + spire.vertex_count + grove.vertex_count;
    let legacy_triangles =
        isle.triangle_count + skiff.triangle_count + spire.triangle_count + grove.triangle_count;
    assert_eq!(legacy_vertices, 7_357);
    assert_eq!(legacy_triangles, 11_708);
    let total_vertices = legacy_vertices + beach.vertex_count;
    let total_triangles = legacy_triangles + beach.triangle_count;
    assert_eq!(total_vertices, 16_525);
    assert_eq!(total_triangles, 28_592);
    assert!(total_vertices < 60_000, "authored scene must stay modest");

    for model in [&isle, &skiff, &spire, &grove, &beach] {
        assert!(model.controllable, "{} must be possessable", model.id);
        assert!(model.bounds.radius() > 0.0);
        assert!(model.bounds.radius() < 100.0);
        assert_mesh_invariants(model);
    }
    // The beach is the one authored film source; its cutscene registers only while
    // the source model is loaded. This checks identity, not brittle camera geometry
    // (the dedicated beach test below pins the authored clip).
    assert_eq!(
        beach.cutscene.as_ref().map(|cutscene| cutscene.id.as_str()),
        Some("tidebreak-arrival")
    );

    // Placements are distinct and define a coherent shared scene (no model at the
    // exact origin by accident, no two centers coincident).
    let centers: Vec<[f32; 3]> = [&isle, &skiff, &spire, &grove, &beach]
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
fn beach_asset_has_expected_metrics_wave_water_and_world_space_cutscene() {
    let beach = generate_model(&parse_model_json(BEACH).unwrap()).unwrap();

    // Exact counts derived from the authored values:
    //   shore  [44,36] heightfield -> 45*37=1665 verts, 2*44*36=3168 tris
    //   water  [88,64] heightfield -> 89*65=5785 verts, 2*88*64=11264 tris
    //   dune   [22,16] heightfield -> 23*17=391 verts,  2*22*16=704 tris
    //   dune-east/rocks/umbrella/sun spheres and cylinders as documented.
    assert_eq!(
        (
            beach.id.as_str(),
            beach.group.as_str(),
            beach.part_count(),
            beach.vertex_count,
            beach.triangle_count
        ),
        ("landscape.tidebreak-cove", "landscapes", 20, 9168, 16884)
    );
    assert!(beach.controllable);
    assert!(beach.bounds.radius() > 0.0 && beach.bounds.radius() < 100.0);
    assert_mesh_invariants(&beach);

    // Exactly one animated leaf: the ocean. Its descriptors are the authored two
    // normalized wave terms; no other primitive silently carries motion.
    let animated: Vec<&cinematic_core::GeneratedPart> = beach
        .parts
        .iter()
        .filter(|part| part.motion.is_some())
        .collect();
    assert_eq!(animated.len(), 1);
    assert_eq!(animated[0].name, "water");
    let terms = animated[0].motion.as_ref().unwrap();
    assert_eq!(terms.len(), 2);
    assert_eq!(terms[0].amplitude, 0.16);
    assert_eq!(terms[0].wavelength, 8.5);
    assert_eq!(terms[0].speed, 1.45);
    assert_eq!(terms[0].phase, 0.1);
    // [1,0.25] normalized once at load time.
    let length = (terms[0].direction[0] * terms[0].direction[0]
        + terms[0].direction[1] * terms[0].direction[1])
        .sqrt();
    assert!((length - 1.0).abs() < 1.0e-6);
    assert!((terms[0].direction[0] - 0.970_142_6).abs() < 1.0e-6);
    assert!((terms[0].direction[1] - 0.242_535_64).abs() < 1.0e-6);
    assert_eq!(terms[1].amplitude, 0.045);
    assert_eq!(terms[1].wavelength, 2.6);

    // The water leaf has its own ocean material, not the pale inherited sand.
    let shore = beach
        .parts
        .iter()
        .find(|part| part.name == "shore")
        .unwrap();
    assert_ne!(animated[0].material.base_color, shore.material.base_color);
    assert!(animated[0].material.roughness < shore.material.roughness);
    assert!(animated[0].material.metallic > shore.material.metallic);

    // The tilted sand heightfield crosses the water plane (local y=0): the front
    // shore edge sits below the ocean while the dune side stays raised, so the
    // shoreline is a real intersection rather than a water platform beside land.
    let shore_min_y = shore
        .mesh
        .positions
        .iter()
        .map(|position| position[1])
        .fold(f32::INFINITY, f32::min);
    let shore_max_y = shore
        .mesh
        .positions
        .iter()
        .map(|position| position[1])
        .fold(f32::NEG_INFINITY, f32::max);
    assert!(shore_min_y < -0.2, "shoreline never enters the water");
    assert!(shore_max_y > 0.5, "shore never rises into dunes");

    // Authored cutscene identity and strictly increasing in-duration camera keys.
    let cutscene = beach.cutscene.as_ref().unwrap();
    assert_eq!(cutscene.id, "tidebreak-arrival");
    assert_eq!(cutscene.name.as_deref(), Some("Tidebreak Arrival"));
    assert_eq!(cutscene.duration, 22.0);
    assert!(!cutscene.looping);
    assert_eq!(cutscene.camera.len(), 5);
    assert!(cutscene.tracks.is_empty());
    assert_eq!(cutscene.camera[0].time, 0.0);
    assert_eq!(cutscene.camera.last().unwrap().time, 22.0);
    for pair in cutscene.camera.windows(2) {
        assert!(pair[0].time < pair[1].time);
        assert!(pair[0].time >= 0.0);
        assert!(pair[1].time <= cutscene.duration);
    }
    // Camera positions stay above the water line for the whole tour.
    assert!(
        cutscene
            .camera
            .iter()
            .all(|key| key.position[1] >= 2.0 && key.target[1] >= 0.5)
    );

    // Five authored models now total 16,525 vertices / 28,592 triangles; the legacy
    // four stay at exactly 7,357 / 11,708 (pinned by the test above), and all remain
    // distinct in scene space so the new cove does not overlap the existing island.
    let isle = generate_model(&parse_model_json(ISLE).unwrap()).unwrap();
    let legacy_total = isle.vertex_count + 949 + 1537 + 1185;
    let legacy_triangles = isle.triangle_count + 1148 + 1888 + 1764;
    assert_eq!(legacy_total, 7_357);
    assert_eq!(legacy_triangles, 11_708);
    assert_eq!(legacy_total + beach.vertex_count, 16_525);
    assert_eq!(legacy_triangles + beach.triangle_count, 28_592);
    let isle_center = isle.bounds.center();
    let beach_center = beach.bounds.center();
    let distance = ((isle_center[0] - beach_center[0]).powi(2)
        + (isle_center[1] - beach_center[1]).powi(2)
        + (isle_center[2] - beach_center[2]).powi(2))
    .sqrt();
    assert!(distance > 5.0, "beach overlaps the origin island");
}

#[test]
fn schema_declares_additive_motion_and_cutscene_defs() {
    let schema: serde_json::Value = serde_json::from_str(SCHEMA).unwrap();
    // Additive only: the old required header stays exactly the same.
    assert_eq!(
        schema["required"],
        serde_json::json!(["schema", "id", "name", "root"])
    );
    assert_eq!(schema["properties"]["cutscene"]["$ref"], "#/$defs/cutscene");
    assert_eq!(
        schema["$defs"]["node"]["properties"]["motion"]["maxItems"],
        4
    );
    assert_eq!(
        schema["$defs"]["motionTerm"]["oneOf"][0]["properties"]["kind"]["const"],
        "wave"
    );
    let wave = &schema["$defs"]["motionTerm"]["oneOf"][0]["properties"];
    assert_eq!(wave["amplitude"]["maximum"], 4);
    assert_eq!(wave["wavelength"]["maximum"], 10000);
    assert_eq!(wave["speed"]["maximum"], 1000);
    assert_eq!(
        schema["$defs"]["cutscene"]["properties"]["camera"]["minItems"],
        2
    );
    assert_eq!(
        schema["$defs"]["cutscene"]["properties"]["camera"]["maxItems"],
        256
    );
    assert_eq!(
        schema["$defs"]["cutscene"]["properties"]["tracks"]["maxItems"],
        32
    );
    assert_eq!(
        schema["$defs"]["cutscene"]["properties"]["duration"]["maximum"],
        3600
    );
}

#[test]
fn catalog_loads_all_models_and_every_root_is_selectable_and_possessable() {
    let mut catalog = ModelCatalog::new();
    catalog.load_json(ISLE).unwrap();
    catalog.load_json(SKIFF).unwrap();
    catalog.load_json(SPIRE).unwrap();
    catalog.load_json(GROVE).unwrap();
    catalog.load_json(BEACH).unwrap();
    assert_eq!(catalog.len(), 5);
    assert_eq!(
        catalog
            .models()
            .iter()
            .map(|model| model.group.as_str())
            .collect::<Vec<_>>(),
        vec![
            "landscapes",
            "vehicles",
            "architecture",
            "landscapes",
            "landscapes"
        ]
    );
    // The source root owns the film registry entry; no separate fake source.
    assert_eq!(
        catalog
            .cutscene("tidebreak-arrival")
            .map(|(model, cutscene)| (model.id.as_str(), cutscene.id.as_str())),
        Some(("landscape.tidebreak-cove", "tidebreak-arrival"))
    );

    let mut engine = EngineState::new();
    for json in [ISLE, SKIFF, SPIRE, GROVE, BEACH] {
        engine.load_model_json(json).unwrap();
    }
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.entity_count, 5);
    // Five authored roots: the original four plus the Tidebreak beach at root5.
    // Every one is selectable, possessable and releasable without disturbing the
    // others; `release_control` keeps selection by design.
    for entity in &snapshot.entities {
        engine.select(&entity.id).unwrap();
        engine.take_control(&entity.id).unwrap();
        assert_eq!(engine.controlled_id(), Some(entity.id.as_str()));
        engine.release_control().unwrap();
        assert_eq!(engine.controlled_id(), None);
        assert_eq!(engine.selected_id(), Some(entity.id.as_str()));
    }
    assert_eq!(
        snapshot.entities.last().unwrap().id,
        "landscape.tidebreak-cove"
    );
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
        cutscene: None,
    };
    assert_eq!(generate_model(&direct).unwrap().vertex_count, 9);
}

#[test]
fn catalog_remove_returns_the_model_and_rewrites_shifted_id_indexes() {
    let mut catalog = ModelCatalog::new();
    catalog.load_json(ISLE).unwrap();
    catalog.load_json(SKIFF).unwrap();
    catalog.load_json(SPIRE).unwrap();
    assert_eq!(catalog.len(), 3);

    // Remove the FIRST of three: Vec::remove shifts the tail down one slot, so the
    // id -> index map must be rewritten or the survivors resolve to stale entries.
    let removed = catalog.remove("landscape.tideglass-isle").unwrap();
    assert_eq!(removed.id, "landscape.tideglass-isle");
    assert_eq!(catalog.len(), 2);
    assert!(!catalog.contains("landscape.tideglass-isle"));
    assert!(catalog.get("landscape.tideglass-isle").is_none());
    assert_eq!(
        catalog
            .models()
            .iter()
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>(),
        vec!["vehicle.sun-skiff", "architecture.relay-spire"]
    );
    let skiff = catalog.get("vehicle.sun-skiff").unwrap();
    assert_eq!(skiff.group, "vehicles");
    assert_eq!(skiff.parts[0].path, "vehicle.sun-skiff/hull");
    let spire = catalog.get("architecture.relay-spire").unwrap();
    assert_eq!(spire.group, "architecture");
    assert_eq!(spire.parts[0].path, "architecture.relay-spire/plinth");

    // An unknown id is a no-op, and the freed id can be inserted again at the end.
    assert!(catalog.remove("landscape.tideglass-isle").is_none());
    assert_eq!(catalog.len(), 2);
    catalog.load_json(ISLE).unwrap();
    assert_eq!(
        catalog
            .models()
            .iter()
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "vehicle.sun-skiff",
            "architecture.relay-spire",
            "landscape.tideglass-isle"
        ]
    );
    assert_eq!(
        catalog
            .get("landscape.tideglass-isle")
            .unwrap()
            .parts
            .first()
            .unwrap()
            .path,
        "landscape.tideglass-isle/terrain"
    );
}
