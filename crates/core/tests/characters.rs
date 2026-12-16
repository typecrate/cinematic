// Modular character acceptance tests.
//
// The four `tests/fixtures/models/people/` documents are authored by
// `tools/generate-people.ts` (T70 moved them out of the shipped `models/` tree into
// the Rust fixture tree; the generator's output directory follows them).
// These tests prove the generated source state, not the generator internals:
//   * every source parses/generates within the wasm-safe caps;
//   * the three standalone components are mesh-for-mesh identical to the matching
//     subtrees of the combined model (same person-local coordinates);
//   * the union of component bounds equals the combined bounds;
//   * the components are inspect-only while the combined root is the single
//     possessable character;
//   * the placed character is clear of every authored scene model.
//
// This file is deliberately separate from `models.rs`: that file pins the five
// scene-model catalog and exact aggregate totals, which must not change merely
// because a new source group exists.
use std::collections::HashMap;

use cinematic_core::error::EngineError;
use cinematic_core::{
    Bounds, EngineState, GeneratedModel, GeneratedPart, ModelFile, Transform, generate_model,
    parse_model_json,
};

const HEAD: &str = include_str!("fixtures/models/people/scarlet-knight-head.json");
const BODY: &str = include_str!("fixtures/models/people/scarlet-knight-body.json");
const ARMOUR: &str = include_str!("fixtures/models/people/scarlet-knight-armour.json");
const COMBINED: &str = include_str!("fixtures/models/people/scarlet-knight.json");

// Scene sources are included only to prove the character placement is clear of
// the existing authored scene; their own metrics stay pinned in models.rs.
const ISLE: &str = include_str!("fixtures/models/landscapes/tideglass-isle.json");
const SKIFF: &str = include_str!("fixtures/models/vehicles/sun-skiff.json");
const SPIRE: &str = include_str!("fixtures/models/architecture/relay-spire.json");
const GROVE: &str = include_str!("fixtures/models/landscapes/crystal-grove.json");
const BEACH: &str = include_str!("fixtures/models/landscapes/tidebreak-cove.json");

const HEAD_ID: &str = "people.scarlet-knight-head";
const BODY_ID: &str = "people.scarlet-knight-body";
const ARMOUR_ID: &str = "people.scarlet-knight-armour";
const COMBINED_ID: &str = "people.scarlet-knight";

const ROOT_TRANSLATION: [f64; 3] = [20.0, 0.0, 2.0];

// Every generated triangle must be CCW around its supplied normal.
fn assert_mesh_invariants(model: &GeneratedModel) {
    for part in &model.parts {
        part.mesh
            .validate()
            .unwrap_or_else(|error| panic!("{} invalid: {error}", part.path));
        for indices in part.mesh.indices.as_chunks::<3>().0 {
            let p0 = part.mesh.positions[indices[0] as usize];
            let p1 = part.mesh.positions[indices[1] as usize];
            let p2 = part.mesh.positions[indices[2] as usize];
            let edge1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
            let edge2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
            let geometric = [
                edge1[1] * edge2[2] - edge1[2] * edge2[1],
                edge1[2] * edge2[0] - edge1[0] * edge2[2],
                edge1[0] * edge2[1] - edge1[1] * edge2[0],
            ];
            let normal = part.mesh.normals[indices[0] as usize];
            let alignment =
                geometric[0] * normal[0] + geometric[1] * normal[1] + geometric[2] * normal[2];
            assert!(alignment > 0.0, "{} has a clockwise triangle", part.path);
        }
    }
}

fn generate(json: &str) -> GeneratedModel {
    generate_model(&parse_model_json(json).unwrap()).unwrap()
}

fn parse(json: &str) -> ModelFile {
    parse_model_json(json).unwrap()
}

fn assert_close(actual: f32, expected: f32, label: &str) {
    assert!(
        (actual - expected).abs() < 1.0e-4,
        "{label}: {actual} != {expected}"
    );
}

// Conservative AABB gap on one axis. Generated bounds already include every
// authored rotation/scale, so a positive gap proves the two world-space boxes do
// not intersect on that axis.
fn axis_gap(a_min: f32, a_max: f32, b_min: f32, b_max: f32) -> f32 {
    if a_max < b_min {
        b_min - a_max
    } else if b_max < a_min {
        a_min - b_max
    } else {
        0.0
    }
}

fn axis_extent(part: &GeneratedPart, axis: usize) -> (f32, f32) {
    part.mesh.positions.iter().fold(
        (f32::INFINITY, f32::NEG_INFINITY),
        |(min, max), position| (min.min(position[axis]), max.max(position[axis])),
    )
}

fn part<'a>(model: &'a GeneratedModel, path: &str) -> &'a GeneratedPart {
    model
        .parts
        .iter()
        .find(|part| part.path == path)
        .unwrap_or_else(|| panic!("missing part {path}"))
}

fn suffix_after_model(path: &str) -> &str {
    // Roots are unnamed by design, so a part path is always
    // "<model-id>/<component>/...". Dropping the model id leaves the shared
    // person-local path and makes component/combined comparison literal.
    path.split_once('/')
        .map(|(_, suffix)| suffix)
        .unwrap_or(path)
}

#[test]
fn character_sources_parse_generate_and_fit_the_caps() {
    let head = generate(HEAD);
    let body = generate(BODY);
    let armour = generate(ARMOUR);
    let combined = generate(COMBINED);

    // Exact counts are derived from the authored primitive segment values in the
    // generator: cuboids 24 verts/12 tris, cylinders 4s+4 verts/4s tris, uv spheres
    // (rings+1)(segments+1) verts and 2*segments*(rings-1) tris.
    assert_eq!(
        (
            head.id.as_str(),
            head.name.as_str(),
            head.group.as_str(),
            head.part_count(),
            head.vertex_count,
            head.triangle_count,
            head.controllable
        ),
        (
            HEAD_ID,
            "Scarlet Knight Head",
            "people",
            29,
            2_857,
            4_056,
            false
        )
    );
    assert_eq!(
        (
            body.id.as_str(),
            body.name.as_str(),
            body.group.as_str(),
            body.part_count(),
            body.vertex_count,
            body.triangle_count,
            body.controllable
        ),
        (
            BODY_ID,
            "Scarlet Knight Body",
            "people",
            44,
            2_440,
            2_640,
            false
        )
    );
    assert_eq!(
        (
            armour.id.as_str(),
            armour.name.as_str(),
            armour.group.as_str(),
            armour.part_count(),
            armour.vertex_count,
            armour.triangle_count,
            armour.controllable
        ),
        (
            ARMOUR_ID,
            "Scarlet Knight Armour",
            "people",
            56,
            4_118,
            5_160,
            false
        )
    );
    assert_eq!(
        (
            combined.id.as_str(),
            combined.name.as_str(),
            combined.group.as_str(),
            combined.part_count(),
            combined.vertex_count,
            combined.triangle_count,
            combined.controllable
        ),
        (
            COMBINED_ID,
            "Scarlet Knight",
            "people",
            129,
            9_415,
            11_856,
            true
        )
    );

    // The combined model is exactly the union of the three component part sets.
    assert_eq!(
        head.part_count() + body.part_count() + armour.part_count(),
        combined.part_count()
    );
    for model in [&head, &body, &armour, &combined] {
        assert!(model.cutscene.is_none());
        assert!(model.parts.iter().all(|part| part.motion.is_none()));
        assert!(model.bounds.radius() > 0.5 && model.bounds.radius() < 2.0);
        assert_mesh_invariants(model);
    }
    assert!(combined.vertex_count < 500_000);
}

#[test]
fn standalone_components_are_mesh_identical_to_combined_subtrees() {
    let head = generate(HEAD);
    let body = generate(BODY);
    let armour = generate(ARMOUR);
    let combined = generate(COMBINED);

    let combined_by_suffix: HashMap<&str, &GeneratedPart> = combined
        .parts
        .iter()
        .map(|part| (suffix_after_model(&part.path), part))
        .collect();
    assert_eq!(combined_by_suffix.len(), combined.part_count());

    let mut seen = 0;
    for (component, expected_prefix) in [(&head, "head/"), (&body, "body/"), (&armour, "armour/")] {
        // The standalone sources are disjoint component groups: each contains only
        // its own builder's subtree, never a copy of the other components.
        assert!(
            component
                .parts
                .iter()
                .all(|part| suffix_after_model(&part.path).starts_with(expected_prefix)),
            "{} contains parts outside {expected_prefix}",
            component.id
        );
        for part in &component.parts {
            let suffix = suffix_after_model(&part.path);
            let counterpart = combined_by_suffix
                .get(suffix)
                .unwrap_or_else(|| panic!("combined model lacks {suffix}"));
            assert_eq!(part.name, counterpart.name, "{suffix} name");
            assert_eq!(part.mesh, counterpart.mesh, "{suffix} mesh");
            assert_eq!(part.material, counterpart.material, "{suffix} material");
            assert_eq!(part.motion, counterpart.motion, "{suffix} motion");
            seen += 1;
        }
    }
    assert_eq!(seen, combined.part_count());
}

#[test]
fn component_bounds_union_equals_combined_bounds_and_root_frame_matches() {
    let head = generate(HEAD);
    let body = generate(BODY);
    let armour = generate(ARMOUR);
    let combined = generate(COMBINED);

    let union = head.bounds.union(body.bounds).union(armour.bounds);
    for axis in 0..3 {
        assert_close(union.min[axis], combined.bounds.min[axis], "union min");
        assert_close(union.max[axis], combined.bounds.max[axis], "union max");
    }

    // Identical roots are the alignment contract. The standalone documents must
    // never be re-pivoted independently.
    for file in [parse(HEAD), parse(BODY), parse(ARMOUR), parse(COMBINED)] {
        assert_eq!(file.group.as_deref(), Some("people"));
        let transform = file
            .root
            .transform
            .unwrap_or_else(|| panic!("{} root has no transform", file.id));
        assert_eq!(
            transform,
            Transform {
                translation: ROOT_TRANSLATION,
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0]
            }
        );
    }
}

#[test]
fn combined_character_has_expected_reference_groups_and_grounded_height() {
    let combined = generate(COMBINED);
    let paths: Vec<&str> = combined
        .parts
        .iter()
        .map(|part| part.path.as_str())
        .collect();

    // Component split: head 29, body 44, armour 56.
    let count_prefix = |prefix: &str| paths.iter().filter(|path| path.starts_with(prefix)).count();
    assert_eq!(
        (
            count_prefix("people.scarlet-knight/head/"),
            count_prefix("people.scarlet-knight/body/"),
            count_prefix("people.scarlet-knight/armour/")
        ),
        (29, 44, 56)
    );

    // Major visual anchors requested by the reference.
    for expected in [
        "people.scarlet-knight/head/hair-back",
        "people.scarlet-knight/head/bangs-center",
        "people.scarlet-knight/head/iris-left",
        "people.scarlet-knight/body/torso/chest",
        "people.scarlet-knight/body/skirt/core",
        "people.scarlet-knight/body/skirt/pleat-01",
        "people.scarlet-knight/body/skirt/pleat-10",
        "people.scarlet-knight/body/belt/band",
        "people.scarlet-knight/body/leg-left/boot-shaft-left",
        "people.scarlet-knight/armour/cuirass/breastplate",
        "people.scarlet-knight/armour/cuirass/gorget",
        "people.scarlet-knight/armour/arm-left/pauldron-upper-left",
        "people.scarlet-knight/armour/arm-left/pauldron-mid-left",
        "people.scarlet-knight/armour/arm-left/pauldron-low-left",
        "people.scarlet-knight/armour/arm-left/vambrace-left",
        "people.scarlet-knight/armour/arm-left/gauntlet-left",
        "people.scarlet-knight/armour/faulds/band-upper",
        "people.scarlet-knight/armour/leg-left/greave-left",
        "people.scarlet-knight/armour/leg-left/sabaton-left",
        "people.scarlet-knight/armour/sword/blade",
        "people.scarlet-knight/armour/sword/tip",
    ] {
        part(&combined, expected);
    }
    let sword_parts = paths
        .iter()
        .filter(|path| path.starts_with("people.scarlet-knight/armour/sword/"))
        .count();
    assert_eq!(sword_parts, 6);

    // Materials read as the reference palette. Colors are linear, so these are
    // dominance/relative checks rather than sRGB brand hex values.
    let hair = part(&combined, "people.scarlet-knight/head/hair-back");
    assert!(hair.material.base_color[0] > hair.material.base_color[1]);
    assert!(hair.material.base_color[0] > hair.material.base_color[2]);
    assert_eq!(hair.material.metallic, 0.0);

    let breastplate = part(
        &combined,
        "people.scarlet-knight/armour/cuirass/breastplate",
    );
    assert!(breastplate.material.metallic >= 0.8);
    assert!(breastplate.material.roughness <= 0.4);

    let blouse = part(&combined, "people.scarlet-knight/body/torso/chest");
    assert_eq!(blouse.material.metallic, 0.0);
    assert!(
        blouse.material.base_color[..3]
            .iter()
            .all(|channel| *channel > 0.8)
    );

    let skirt = part(&combined, "people.scarlet-knight/body/skirt/core");
    assert!(skirt.material.base_color[2] > skirt.material.base_color[0]);
    assert!(skirt.material.base_color[2] > skirt.material.base_color[1]);

    let belt = part(&combined, "people.scarlet-knight/body/belt/band");
    assert!(belt.material.base_color[0] > belt.material.base_color[1]);
    assert!(belt.material.base_color[1] > belt.material.base_color[2]);

    let skin = part(&combined, "people.scarlet-knight/body/arm-left/hand-left");
    assert_eq!(skin.material.metallic, 0.0);
    assert!(skin.material.base_color[0] > skin.material.base_color[1]);
    assert!(skin.material.base_color[1] > skin.material.base_color[2]);

    let blade = part(&combined, "people.scarlet-knight/armour/sword/blade");
    assert!(blade.material.metallic >= 0.8);
    assert!(blade.material.base_color[0] > 0.7);

    // Feet sit exactly on the authored ground plane; the adult figure is 1.849
    // units tall (inside the deliberate 1.8..2.0 adult range) and faces +Z.
    assert_eq!(combined.bounds.min[1], 0.0);
    let height = combined.bounds.max[1] - combined.bounds.min[1];
    assert_close(height, 1.849, "character height");
    assert!(height > 1.8 && height < 2.0);
    let size = combined.bounds.size();
    assert!(size[0] > 0.5 && size[0] < 0.8, "humanoid width {}", size[0]);
    assert!(size[2] > 0.5 && size[2] < 0.8, "humanoid depth {}", size[2]);
    assert_close(combined.bounds.center()[0], 20.0, "root-aligned x");

    let skull = part(&combined, "people.scarlet-knight/head/skull");
    let nose = part(&combined, "people.scarlet-knight/head/nose");
    let skull_z = skull
        .mesh
        .positions
        .iter()
        .map(|position| position[2])
        .fold(f32::NEG_INFINITY, f32::max);
    let nose_z = nose
        .mesh
        .positions
        .iter()
        .map(|position| position[2])
        .fold(f32::NEG_INFINITY, f32::max);
    assert!(nose_z > skull_z, "face details must point toward +Z");

    let grip = part(&combined, "people.scarlet-knight/armour/sword/grip");
    let tip = part(&combined, "people.scarlet-knight/armour/sword/tip");
    let (grip_min_y, _grip_max_y) = axis_extent(grip, 1);
    let (_tip_min_y, tip_max_y) = axis_extent(tip, 1);
    let (_grip_min_z, grip_max_z) = axis_extent(grip, 2);
    let (tip_min_z, _tip_max_z) = axis_extent(tip, 2);
    // The point is actually below the hilt, not merely forward of it: the entire
    // tip mesh sits below the grip's lowest vertex.
    assert!(
        tip_max_y < grip_min_y,
        "sword tip (max y {tip_max_y}) is not below the grip (min y {grip_min_y})"
    );
    // The blade still angles forward and down away from the skirt as authored.
    assert!(
        tip_min_z > grip_max_z,
        "sword tip is not forward of the grip"
    );

    // Long hair reaches roughly hip level (y < 1.0) rather than stopping at the
    // shoulders; check the whole hair/lock subtree, not just the upper back mass.
    let hair_min_y = combined
        .parts
        .iter()
        .filter(|part| part.path.contains("/hair") || part.path.contains("/lock"))
        .flat_map(|part| part.mesh.positions.iter())
        .map(|position| position[1])
        .fold(f32::INFINITY, f32::min);
    assert!(
        hair_min_y < 1.0,
        "hair does not read as very long: {hair_min_y}"
    );
}

#[test]
fn character_placement_is_clear_of_every_authored_scene_model() {
    // The name now means what it says: the character's world AABB must have a
    // positive Euclidean gap from every authored scene AABB. Rotations are already
    // baked into generated bounds, so this is a conservative non-intersection proof.
    const MIN_CLEARANCE: f32 = 0.5;
    let combined = generate(COMBINED);
    for json in [ISLE, SKIFF, SPIRE, GROVE, BEACH] {
        let scene = generate(json);
        let gaps = [
            axis_gap(
                combined.bounds.min[0],
                combined.bounds.max[0],
                scene.bounds.min[0],
                scene.bounds.max[0],
            ),
            axis_gap(
                combined.bounds.min[1],
                combined.bounds.max[1],
                scene.bounds.min[1],
                scene.bounds.max[1],
            ),
            axis_gap(
                combined.bounds.min[2],
                combined.bounds.max[2],
                scene.bounds.min[2],
                scene.bounds.max[2],
            ),
        ];
        let clearance = (gaps[0] * gaps[0] + gaps[1] * gaps[1] + gaps[2] * gaps[2]).sqrt();
        assert!(
            clearance > MIN_CLEARANCE,
            "character AABB is not clear of {} (gap {clearance} <= {MIN_CLEARANCE})",
            scene.id
        );
    }
}

#[test]
fn components_are_inspect_only_and_combined_is_the_single_possessable_root() {
    let mut engine = EngineState::new();
    for json in [HEAD, BODY, ARMOUR, COMBINED] {
        engine.load_model_json(json).unwrap();
    }
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.entity_count, 4);
    let mut controllability: HashMap<&str, bool> = HashMap::new();
    for entity in &snapshot.entities {
        controllability.insert(entity.id.as_str(), entity.controllable);
    }
    assert_eq!(controllability.get(HEAD_ID), Some(&false));
    assert_eq!(controllability.get(BODY_ID), Some(&false));
    assert_eq!(controllability.get(ARMOUR_ID), Some(&false));
    assert_eq!(controllability.get(COMBINED_ID), Some(&true));

    // The three components are still selectable (inspectable), but possession is
    // rejected. This is what prevents a user from moving one separated part.
    for id in [HEAD_ID, BODY_ID, ARMOUR_ID] {
        engine.select(id).unwrap();
        assert!(matches!(
            engine.take_control(id),
            Err(EngineError::NotControllable { .. })
        ));
    }

    engine.take_control(COMBINED_ID).unwrap();
    assert_eq!(engine.controlled_id(), Some(COMBINED_ID));
    assert_eq!(engine.selected_id(), Some(COMBINED_ID));
    engine.release_control().unwrap();
    assert_eq!(engine.controlled_id(), None);

    // The union of the four documents and the five scene documents is a valid
    // dashboard catalog; the character group sorts last and adds no cutscene.
    let mut catalog = cinematic_core::ModelCatalog::new();
    for json in [
        ISLE, SKIFF, SPIRE, GROVE, BEACH, HEAD, BODY, ARMOUR, COMBINED,
    ] {
        catalog.load_json(json).unwrap();
    }
    assert_eq!(catalog.len(), 9);
    assert_eq!(
        catalog
            .models()
            .iter()
            .filter(|model| model.group == "people")
            .count(),
        4
    );
}

#[test]
fn bounds_union_is_stable_when_combining_bounds_in_any_order() {
    let head = generate(HEAD);
    let body = generate(BODY);
    let armour = generate(ARMOUR);
    let combined = generate(COMBINED);
    let expected: Bounds = combined.bounds;
    for union in [
        head.bounds.union(body.bounds).union(armour.bounds),
        armour.bounds.union(head.bounds).union(body.bounds),
        body.bounds.union(armour.bounds).union(head.bounds),
    ] {
        for axis in 0..3 {
            assert_close(union.min[axis], expected.min[axis], "ordered union min");
            assert_close(union.max[axis], expected.max[axis], "ordered union max");
        }
    }
}
