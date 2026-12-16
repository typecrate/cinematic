// `cinematic.assembly/v1` integration tests: schema validation, library
// registration, resolution (duplicates/nesting/cycles/depth/limits), exact derived
// bounds, nested-root semantics, animation groups, runtime status lifecycle,
// animation commands, measured metrics and snapshot rows.
//
// Everything here is renderer-neutral: no Bevy, no GPU, no I/O. JSON documents are
// constructed with serde_json so each test states its exact authored values.
use cinematic_core::{
    AssemblyError, AssemblyFile, AssetStatus, EngineError, EngineState, GeneratedModel,
    MAX_ASSEMBLY_GROUPS, SourceMetrics, parse_assembly_json, parse_asset_json, resolve_assembly,
};
use serde_json::{Value, json};

fn asset_json(
    id: &str,
    uri: &str,
    min: [f64; 3],
    max: [f64; 3],
    root: Value,
    animation: Option<Value>,
) -> String {
    let mut source = json!({ "uri": uri, "scene": 0 });
    if let Some(animation) = animation {
        source["animation"] = animation;
    }
    json!({
        "schema": "cinematic.asset/v1",
        "id": id,
        "name": id,
        "source": source,
        "bounds": { "min": min, "max": max },
        "root": root
    })
    .to_string()
}

fn body_asset() -> String {
    asset_json(
        "library.body",
        "assets/people/body.glb",
        [-0.5, 0.0, -0.5],
        [0.5, 2.0, 0.5],
        json!({ "transform": {} }),
        None,
    )
}

fn head_asset() -> String {
    asset_json(
        "library.head",
        "assets/people/head.glb",
        [-0.25, 0.0, -0.25],
        [0.25, 0.5, 0.25],
        json!({ "transform": { "translation": [0.0, 2.0, 0.0] } }),
        Some(json!({ "clip": 2, "autoplay": false, "repeat": true })),
    )
}

fn wheel_asset() -> String {
    asset_json(
        "library.wheel",
        "assets/vehicles/wheel.glb",
        [-0.5, -0.5, -0.5],
        [0.5, 0.5, 0.5],
        json!({ "transform": {} }),
        None,
    )
}

fn base_assembly() -> String {
    json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.base",
        "name": "Robot Base",
        "animation_groups": {
            "idle": { "clip": 1, "play": true, "repeat": true, "speed": 2.0, "time": 0.5 }
        },
        "components": [
            { "name": "body", "asset": "library.body" },
            { "name": "head", "asset": "library.head", "animation_group": "idle" }
        ]
    })
    .to_string()
}

fn wheels_assembly() -> String {
    json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.wheels",
        "name": "Robot Wheels",
        // This root must be ignored when robot.wheels is used as a component.
        "root": { "transform": { "translation": [100.0, 0.0, 0.0] } },
        "components": [
            { "name": "wheel-left", "asset": "library.wheel", "transform": { "translation": [-1.0, 0.0, 0.0] } },
            { "name": "wheel-right", "asset": "library.wheel", "transform": { "translation": [1.0, 0.0, 0.0] } }
        ]
    })
    .to_string()
}

fn full_assembly() -> String {
    json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.full",
        "name": "Robot Full",
        "root": { "transform": { "translation": [10.0, 0.0, 0.0] } },
        "animation_groups": {
            "idle": { "clip": 1, "play": true, "repeat": true, "speed": 2.0, "time": 0.5 }
        },
        "components": [
            { "name": "torso", "asset": "library.body" },
            { "name": "head", "asset": "library.head", "animation_group": "idle" },
            { "name": "wheels", "assembly": "robot.wheels", "transform": { "translation": [0.0, 0.0, 3.0] } },
            // Duplicate reference to the same wheel source instance.
            { "name": "spare", "asset": "library.wheel", "transform": { "translation": [0.0, 0.0, -3.0] } }
        ]
    })
    .to_string()
}

fn engine_with_libraries() -> EngineState {
    let mut engine = EngineState::new();
    for asset in [body_asset(), head_asset(), wheel_asset()] {
        engine
            .register_asset_library_json(&asset)
            .expect("asset library");
    }
    for assembly in [base_assembly(), wheels_assembly(), full_assembly()] {
        engine
            .register_assembly_library_json(&assembly)
            .expect("assembly library");
    }
    engine
}

fn model(engine: &EngineState) -> &GeneratedModel {
    &engine.models()[0]
}

#[test]
fn library_registration_is_idempotent_and_conflicts_are_rejected() {
    let mut engine = EngineState::new();
    let body = body_asset();
    assert_eq!(
        engine.register_asset_library_json(&body).unwrap(),
        "library.body"
    );
    // Identical re-registration is an idempotent success (the dashboard registers
    // every library source before each assembly load attempt).
    assert_eq!(
        engine.register_asset_library_json(&body).unwrap(),
        "library.body"
    );
    let changed = body.replace("body.glb", "body-v2.glb");
    assert!(matches!(
        engine.register_asset_library_json(&changed),
        Err(EngineError::Assembly(AssemblyError::LibraryConflict {
            kind: "asset",
            ..
        }))
    ));
    assert_eq!(engine.library().asset_count(), 1);

    let base = base_assembly();
    engine.register_assembly_library_json(&base).unwrap();
    engine.register_assembly_library_json(&base).unwrap();
    let changed = base.replace("\"speed\":2.0", "\"speed\":3.0");
    assert!(matches!(
        engine.register_assembly_library_json(&changed),
        Err(EngineError::Assembly(AssemblyError::LibraryConflict {
            kind: "assembly",
            ..
        }))
    ));
    assert_eq!(engine.library().assembly_count(), 1);
}

#[test]
fn resolution_derives_exact_bounds_and_leaf_transform_chains() {
    let engine = engine_with_libraries();
    let file = parse_assembly_json(&full_assembly()).unwrap();
    let resolved = resolve_assembly(engine.library(), &file).unwrap();

    // Exact union of: torso (0.5x2x0.5 at +10x), head (0.5x0.5x0.5 at +2y),
    // wheels-3z (each 1x1x1 at x -1/+1, z+3), spare wheel at z-3. Nested
    // robot.wheels root [100,0,0] must NOT shift anything.
    assert_eq!(resolved.bounds.min, [8.5, -0.5, -3.5]);
    assert_eq!(resolved.bounds.max, [11.5, 2.5, 3.5]);

    let keys: Vec<&str> = resolved
        .descriptor
        .leaves
        .iter()
        .map(|leaf| leaf.key.as_str())
        .collect();
    assert_eq!(
        keys,
        vec![
            "torso",
            "head",
            "wheels/wheel-left",
            "wheels/wheel-right",
            "spare"
        ]
    );

    // Duplicate refs are allowed and both resolve to the same source.
    let wheel_left = resolved
        .descriptor
        .leaves
        .iter()
        .find(|leaf| leaf.key == "wheels/wheel-left")
        .unwrap();
    let wheel_right = resolved
        .descriptor
        .leaves
        .iter()
        .find(|leaf| leaf.key == "wheels/wheel-right")
        .unwrap();
    assert_eq!(wheel_left.asset_id, "library.wheel");
    assert_eq!(wheel_right.asset_id, "library.wheel");
    assert_eq!(wheel_left.transforms.len(), 3);
    // Component chain outermost-first: wheels component translate z+3, wheel-left
    // translate x-1, then the wheel asset's identity root. The top-level robot.full
    // root is NOT part of the leaf chain (the adapter applies it once above).
    assert_eq!(wheel_left.transforms[0].translation, [0.0, 0.0, 3.0]);
    assert_eq!(wheel_left.transforms[1].translation, [-1.0, 0.0, 0.0]);
    assert_eq!(wheel_left.transforms[2].translation, [0.0, 0.0, 0.0]);
    // The nested definition root [100,0,0] is nowhere in the chain.
    assert!(
        wheel_left
            .transforms
            .iter()
            .all(|frame| frame.translation != [100.0, 0.0, 0.0])
    );

    // Top-level root is exposed once for the assembly placement entity.
    assert_eq!(resolved.descriptor.root.translation, [10.0, 0.0, 0.0]);
    // Group declarations merge across a nested definition only when identical;
    // here full/base both declare idle identically and the head leaf references it.
    assert_eq!(
        resolved.descriptor.groups.get("idle"),
        Some(&cinematic_core::AssemblyAnimationState {
            clip: Some(1),
            play: true,
            repeat: true,
            speed: 2.0,
            time: Some(0.5)
        })
    );
    let head = resolved
        .descriptor
        .leaves
        .iter()
        .find(|leaf| leaf.key == "head")
        .unwrap();
    assert_eq!(head.animation_group.as_deref(), Some("idle"));
    assert_eq!(
        head.default_animation,
        Some(cinematic_core::AssetAnimation {
            clip: 2,
            autoplay: false,
            repeat: true
        })
    );
}

#[test]
fn single_definition_bounds_match_authored_component_placement() {
    let engine = engine_with_libraries();
    let resolved = resolve_assembly(
        engine.library(),
        &parse_assembly_json(&base_assembly()).unwrap(),
    )
    .unwrap();
    // body [-0.5..0.5, 0..2, -0.5..0.5] union head asset-root +2y [-0.25..0.25,
    // 2..2.5, -0.25..0.25].
    assert_eq!(resolved.bounds.min, [-0.5, 0.0, -0.5]);
    assert_eq!(resolved.bounds.max, [0.5, 2.5, 0.5]);
}

#[test]
fn schema_and_structure_validation_is_exact() {
    let mut wrong_schema: Value = serde_json::from_str(&base_assembly()).unwrap();
    wrong_schema["schema"] = json!("cinematic.assembly/v2");
    assert!(matches!(
        parse_assembly_json(&wrong_schema.to_string()),
        Err(AssemblyError::WrongSchema { .. })
    ));

    let mut bad_id: Value = serde_json::from_str(&base_assembly()).unwrap();
    bad_id["id"] = json!("9 bad id");
    assert!(matches!(
        parse_assembly_json(&bad_id.to_string()),
        Err(AssemblyError::InvalidAssemblyId { .. })
    ));

    // Unknown fields are rejected (typos never become silent defaults).
    let mut unknown: Value = serde_json::from_str(&base_assembly()).unwrap();
    unknown["extra"] = json!(true);
    assert!(matches!(
        parse_assembly_json(&unknown.to_string()),
        Err(AssemblyError::Json { .. })
    ));

    // Exactly one of asset/assembly per component.
    let mut both: Value = serde_json::from_str(&base_assembly()).unwrap();
    both["components"][0]["assembly"] = json!("robot.wheels");
    assert!(matches!(
        parse_assembly_json(&both.to_string()),
        Err(AssemblyError::InvalidValue {
            field: "components",
            ..
        })
    ));

    let mut neither: Value = serde_json::from_str(&base_assembly()).unwrap();
    neither["components"][0]
        .as_object_mut()
        .unwrap()
        .remove("asset");
    assert!(matches!(
        parse_assembly_json(&neither.to_string()),
        Err(AssemblyError::InvalidValue {
            field: "components",
            ..
        })
    ));

    let mut duplicate: Value = serde_json::from_str(&base_assembly()).unwrap();
    duplicate["components"][1]["name"] = json!("body");
    assert!(matches!(
        parse_assembly_json(&duplicate.to_string()),
        Err(AssemblyError::DuplicateComponentName { .. })
    ));

    let mut both_animation: Value = serde_json::from_str(&base_assembly()).unwrap();
    both_animation["components"][1]["animation"] = json!({ "clip": 0 });
    assert!(matches!(
        parse_assembly_json(&both_animation.to_string()),
        Err(AssemblyError::InvalidValue {
            field: "components.animation",
            ..
        })
    ));

    let mut nested_override: Value = serde_json::from_str(&full_assembly()).unwrap();
    nested_override["components"][2]["animation_group"] = json!("idle");
    assert!(matches!(
        parse_assembly_json(&nested_override.to_string()),
        Err(AssemblyError::InvalidValue {
            field: "components",
            ..
        })
    ));

    // Animation bounds.
    for (field, patch) in [
        ("clip", json!({ "clip": 4097 })),
        ("speed", json!({ "speed": 16.5 })),
        ("time", json!({ "time": -1.0 })),
        ("time", json!({ "time": 4000.0 })),
    ] {
        let mut invalid: Value = serde_json::from_str(&base_assembly()).unwrap();
        invalid["animation_groups"]["idle"] = patch;
        let error = parse_assembly_json(&invalid.to_string()).unwrap_err();
        match field {
            "clip" => assert!(matches!(
                error,
                AssemblyError::InvalidValue {
                    field: "animation_groups",
                    ..
                }
            )),
            _ => assert!(matches!(
                error,
                AssemblyError::InvalidValue {
                    field: "animation_groups",
                    ..
                }
            )),
        }
    }

    // Direct self-reference is rejected at registration; indirect cycles resolve.
    let mut self_ref: Value = serde_json::from_str(&base_assembly()).unwrap();
    self_ref["components"][0]
        .as_object_mut()
        .unwrap()
        .remove("asset");
    self_ref["components"][0]["assembly"] = json!("robot.base");
    let error = parse_assembly_json(&self_ref.to_string()).unwrap_err();
    assert!(matches!(error, AssemblyError::Cycle { .. }));
}

#[test]
fn component_and_leaf_limits_are_enforced() {
    // 257 direct components exceed the per-definition cap.
    let mut components = Vec::new();
    for index in 0..257 {
        components.push(json!({ "name": format!("part-{index}"), "asset": "library.wheel" }));
    }
    let too_many = json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.too-many",
        "name": "Too Many",
        "components": components
    });
    assert!(matches!(
        parse_assembly_json(&too_many.to_string()),
        Err(AssemblyError::TooManyComponents {
            count: 257,
            max: 256,
            ..
        })
    ));

    // 256 outer components * 3 leaves = 768 resolved leaves > 512.
    let engine_json = |id: &str, components: Value| {
        json!({
            "schema": "cinematic.assembly/v1",
            "id": id,
            "name": id,
            "components": components
        })
        .to_string()
    };
    let pack = engine_json(
        "robot.pack",
        json!([
            { "name": "a", "asset": "library.wheel" },
            { "name": "b", "asset": "library.body" },
            { "name": "c", "asset": "library.head" }
        ]),
    );
    let mut outer = Vec::new();
    for index in 0..256 {
        outer.push(json!({ "name": format!("p-{index}"), "assembly": "robot.pack" }));
    }
    let outer = engine_json("robot.outer", Value::Array(outer));
    let mut engine = EngineState::new();
    for asset in [body_asset(), head_asset(), wheel_asset()] {
        engine.register_asset_library_json(&asset).unwrap();
    }
    engine.register_assembly_library_json(&pack).unwrap();
    engine.register_assembly_library_json(&outer).unwrap();
    let error = engine.load_assembly_json("robot.outer").unwrap_err();
    assert!(matches!(
        error,
        EngineError::Assembly(AssemblyError::TooManyLeaves {
            count: 513,
            max: 512,
            ..
        })
    ));
}

#[test]
fn cycles_are_rejected_with_the_loop_in_the_message() {
    let mut engine = EngineState::new();
    engine.register_asset_library_json(&wheel_asset()).unwrap();
    let definition = |id: &str, nested: &str| {
        json!({
            "schema": "cinematic.assembly/v1",
            "id": id,
            "name": id,
            "components": [{ "name": "next", "assembly": nested }]
        })
        .to_string()
    };
    engine
        .register_assembly_library_json(&definition("robot.a", "robot.b"))
        .unwrap();
    engine
        .register_assembly_library_json(&definition("robot.b", "robot.a"))
        .unwrap();
    let error = engine.load_assembly_json("robot.a").unwrap_err();
    match error {
        EngineError::Assembly(AssemblyError::Cycle { chain }) => {
            assert_eq!(chain, "robot.a -> robot.b -> robot.a");
        }
        other => panic!("expected cycle error, got {other:?}"),
    }
    assert!(engine.models().is_empty());
}

#[test]
fn depth_limit_counts_the_top_level_definition() {
    let definition = |index: usize, last: usize| {
        let components = if index < last {
            json!([{ "name": "next", "assembly": format!("robot.level-{}", index + 1) }])
        } else {
            json!([{ "name": "wheel", "asset": "library.wheel" }])
        };
        json!({
            "schema": "cinematic.assembly/v1",
            "id": format!("robot.level-{index}"),
            "name": format!("Level {index}"),
            "components": components
        })
        .to_string()
    };

    // Exactly 8 definitions in the chain resolves (top-level + 7 nested).
    let mut eight = EngineState::new();
    eight.register_asset_library_json(&wheel_asset()).unwrap();
    for index in 1..=8 {
        eight
            .register_assembly_library_json(&definition(index, 8))
            .unwrap();
    }
    eight
        .load_assembly_json("robot.level-1")
        .expect("8-deep chain is allowed");

    // 9 definitions fail when descending from the 8th.
    let mut nine = EngineState::new();
    nine.register_asset_library_json(&wheel_asset()).unwrap();
    for index in 1..=9 {
        nine.register_assembly_library_json(&definition(index, 9))
            .unwrap();
    }
    let error = nine.load_assembly_json("robot.level-1").unwrap_err();
    assert!(matches!(
        error,
        EngineError::Assembly(AssemblyError::TooDeep { max: 8, .. })
    ));
}

#[test]
fn animation_group_declarations_must_merge_identically() {
    let mut engine = EngineState::new();
    engine.register_asset_library_json(&wheel_asset()).unwrap();
    let inner = json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.inner",
        "name": "Inner",
        "animation_groups": { "idle": { "clip": 4, "speed": 1.0 } },
        "components": [{ "name": "wheel", "asset": "library.wheel", "animation_group": "idle" }]
    })
    .to_string();
    let outer = json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.outer",
        "name": "Outer",
        "animation_groups": { "idle": { "clip": 5, "speed": 1.0 } },
        "components": [{ "name": "inner", "assembly": "robot.inner" }]
    })
    .to_string();
    engine.register_assembly_library_json(&inner).unwrap();
    engine.register_assembly_library_json(&outer).unwrap();
    let error = engine.load_assembly_json("robot.outer").unwrap_err();
    assert!(matches!(
        error,
        EngineError::Assembly(AssemblyError::AnimationGroupConflict { name }) if name == "idle"
    ));
}

#[test]
fn unknown_library_references_fail_load_without_mutating_the_catalog() {
    let mut engine = EngineState::new();
    engine
        .register_assembly_library_json(&full_assembly())
        .unwrap();
    let revision = engine.catalog_revision();
    let error = engine.load_assembly_json("robot.full").unwrap_err();
    match error {
        EngineError::Assembly(AssemblyError::UnknownLibraryAsset { id, path }) => {
            assert_eq!(id, "library.body");
            assert_eq!(path, "robot.full/torso");
        }
        other => panic!("expected unknown library asset, got {other:?}"),
    }
    assert_eq!(engine.catalog_revision(), revision);
    assert!(engine.models().is_empty());
    assert!(engine.library().assembly("robot.full").is_some());
}

#[test]
fn assembly_status_lifecycle_is_per_leaf_and_terminal_until_reload() {
    let mut engine = engine_with_libraries();
    let id = engine.load_assembly_json("robot.full").unwrap();
    assert_eq!(id, "robot.full");
    assert_eq!(
        engine.assembly_status("robot.full"),
        Some(AssetStatus::Pending)
    );
    for key in [
        "torso",
        "head",
        "wheels/wheel-left",
        "wheels/wheel-right",
        "spare",
    ] {
        assert_eq!(
            engine.assembly_component_status("robot.full", key),
            Some(AssetStatus::Pending)
        );
    }

    // One failed leaf makes the whole instance failed.
    engine
        .mark_assembly_component_failed("robot.full", "head", "failed to load head")
        .unwrap();
    assert_eq!(
        engine.assembly_status("robot.full"),
        Some(AssetStatus::Failed)
    );
    assert_eq!(
        engine.assembly_component_error("robot.full", "head"),
        Some("failed to load head")
    );
    // failed -> failed keeps the first message and is idempotent.
    engine
        .mark_assembly_component_failed("robot.full", "head", "different message")
        .unwrap();
    assert_eq!(
        engine.assembly_component_error("robot.full", "head"),
        Some("failed to load head")
    );
    // failed -> ready is a terminal conflict.
    assert!(matches!(
        engine.mark_assembly_component_ready("robot.full", "head"),
        Err(EngineError::AssemblyStatusConflict { .. })
    ));

    // Remaining leaves can reach ready; the instance stays failed.
    for key in ["torso", "wheels/wheel-left", "wheels/wheel-right", "spare"] {
        engine
            .mark_assembly_component_ready("robot.full", key)
            .unwrap();
    }
    assert_eq!(
        engine.assembly_status("robot.full"),
        Some(AssetStatus::Failed)
    );

    // Unload removes runtime state but keeps every library definition.
    engine.unload_model("robot.full").unwrap();
    assert_eq!(engine.assembly_status("robot.full"), None);
    assert_eq!(engine.library().asset_count(), 3);
    assert_eq!(engine.library().assembly_count(), 3);

    // Reload starts a fresh, fully pending registration with a new generation.
    engine.load_assembly_json("robot.full").unwrap();
    let descriptor = model(&engine).assembly.as_ref().unwrap();
    assert!(descriptor.generation >= 2);
    assert_eq!(
        engine.assembly_status("robot.full"),
        Some(AssetStatus::Pending)
    );
    assert_eq!(
        engine.assembly_component_status("robot.full", "head"),
        Some(AssetStatus::Pending)
    );
}

#[test]
fn playback_exposes_desired_clip_play_speed_time_and_shared_groups() {
    let mut engine = engine_with_libraries();
    engine.load_assembly_json("robot.full").unwrap();

    // Grouped head: group state wins over the asset manifest default (clip 2,
    // autoplay false). Ungrouped spare seeds the neutral state.
    let playback = engine.assembly_playback("robot.full").unwrap();
    assert_eq!(
        playback.get("head"),
        Some(&cinematic_core::AssemblyAnimationPlayback {
            clip: Some(1),
            play: true,
            repeat: true,
            speed: 2.0,
            time: Some(0.5),
            generation: 0
        })
    );
    assert_eq!(
        playback.get("spare"),
        Some(&cinematic_core::AssemblyAnimationPlayback {
            clip: None,
            play: true,
            repeat: true,
            speed: 1.0,
            time: None,
            generation: 0
        })
    );

    // Group command: only provided fields change; the seek bumps generation.
    engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.full","group":"idle","clip":3,"play":false,"speed":0.5,"time":1.25}"#,
        )
        .unwrap();
    let playback = engine.assembly_playback("robot.full").unwrap();
    assert_eq!(
        playback.get("head"),
        Some(&cinematic_core::AssemblyAnimationPlayback {
            clip: Some(3),
            play: false,
            repeat: true,
            speed: 0.5,
            time: Some(1.25),
            generation: 1
        })
    );

    // Component command on an ungrouped leaf.
    engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.full","component":"spare","clip":0,"play":true,"speed":1.5,"time":0.0}"#,
        )
        .unwrap();
    let spare = engine
        .assembly_leaf_playback("robot.full", "spare")
        .unwrap();
    assert_eq!(spare.clip, Some(0));
    assert_eq!(spare.speed, 1.5);
    assert_eq!(spare.time, Some(0.0));
    assert_eq!(spare.generation, 1);

    // Targeting a grouped leaf by component updates its shared group.
    engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.full","component":"head","clip":4}"#,
        )
        .unwrap();
    let head = engine.assembly_leaf_playback("robot.full", "head").unwrap();
    assert_eq!(head.clip, Some(4));
    assert_eq!(head.generation, 1);

    // Invalid targets/values are rejected without touching desired state.
    let before = engine.assembly_playback("robot.full").unwrap();
    for (command, pattern) in [
        (
            r#"{"action":"set_animation","target":"robot.full","group":"missing","clip":0}"#,
            "group",
        ),
        (
            r#"{"action":"set_animation","target":"robot.full","component":"missing","clip":0}"#,
            "component",
        ),
        (
            r#"{"action":"set_animation","target":"robot.missing","group":"idle","clip":0}"#,
            "instance",
        ),
        (
            r#"{"action":"set_animation","target":"robot.full","group":"idle","component":"head","clip":0}"#,
            "target",
        ),
        (
            r#"{"action":"set_animation","target":"robot.full","group":"idle","speed":17.0}"#,
            "speed",
        ),
        (
            r#"{"action":"set_animation","target":"robot.full","group":"idle","time":-1.0}"#,
            "time",
        ),
        (
            r#"{"action":"set_animation","target":"robot.full","group":"idle"}"#,
            "clip/play/repeat/speed/time",
        ),
    ] {
        let error = engine.animation_command_json(command).unwrap_err();
        match pattern {
            "group" => assert!(
                matches!(error, EngineError::UnknownAssemblyGroup { .. }),
                "{error:?}"
            ),
            "component" => {
                assert!(
                    matches!(error, EngineError::UnknownAssemblyComponent { .. }),
                    "{error:?}"
                )
            }
            "instance" => assert!(
                matches!(error, EngineError::UnknownAssembly { .. }),
                "{error:?}"
            ),
            "target" => assert!(
                matches!(
                    error,
                    EngineError::InvalidInput {
                        field: "animation target",
                        ..
                    }
                ),
                "{error:?}"
            ),
            "speed" => assert!(
                matches!(
                    error,
                    EngineError::InvalidInput {
                        field: "animation speed",
                        ..
                    }
                ),
                "{error:?}"
            ),
            "time" => assert!(
                matches!(
                    error,
                    EngineError::InvalidInput {
                        field: "animation time",
                        ..
                    }
                ),
                "{error:?}"
            ),
            _ => assert!(
                matches!(
                    error,
                    EngineError::InvalidInput {
                        field: "animation command",
                        ..
                    }
                ),
                "{error:?}"
            ),
        }
        assert_eq!(engine.assembly_playback("robot.full").unwrap(), before);
    }
}

#[test]
fn measured_metrics_are_only_aggregated_when_every_leaf_is_measured() {
    let mut engine = engine_with_libraries();
    engine.load_assembly_json("robot.full").unwrap();
    assert_eq!(engine.source_metrics("assets/people/body.glb"), None);
    assert_eq!(
        engine
            .models()
            .first()
            .and_then(|model| model.assembly.as_ref())
            .map(|descriptor| descriptor.leaves.len()),
        Some(5)
    );

    let body_metrics = SourceMetrics {
        vertices: 100,
        triangles: 50,
        images: 2,
        texture_bytes: 1_000,
    };
    let head_metrics = SourceMetrics {
        vertices: 10,
        triangles: 8,
        images: 1,
        texture_bytes: 200,
    };
    let wheel_metrics = SourceMetrics {
        vertices: 20,
        triangles: 12,
        images: 1,
        texture_bytes: 300,
    };
    engine.report_source_metrics("assets/people/body.glb", body_metrics);
    engine.report_source_metrics("assets/people/head.glb", head_metrics);
    // Instance total is still absent while the wheel source is unmeasured.
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.models[0].assembly.as_ref().unwrap().measured, None);
    assert_eq!(snapshot.models[0].vertices, 0);
    assert_eq!(snapshot.entities[0].metrics.vertices, 0);

    engine.report_source_metrics("assets/vehicles/wheel.glb", wheel_metrics);
    let snapshot = engine.snapshot();
    let assembly = snapshot.models[0].assembly.as_ref().unwrap();
    // Duplicate wheel references count per leaf (two wheels + spare = 3 * wheel).
    assert_eq!(
        assembly.measured,
        Some(SourceMetrics {
            vertices: 100 + 10 + 3 * 20,
            triangles: 50 + 8 + 3 * 12,
            images: 2 + 1 + 3,
            texture_bytes: 1_000 + 200 + 900,
        })
    );
    assert_eq!(snapshot.models[0].vertices, 170);
    assert_eq!(snapshot.models[0].triangles, 94);
    assert_eq!(snapshot.models[0].parts, 5);
    assert_eq!(snapshot.entities[0].kind, "assembly");
    assert_eq!(snapshot.entities[0].metrics.parts, 5);
    // Per-leaf measured rows are the source metric of that leaf's URI.
    assert_eq!(assembly.components[0].measured, Some(body_metrics));
    assert_eq!(
        assembly
            .components
            .iter()
            .find(|component| component.key == "wheels/wheel-left")
            .unwrap()
            .measured,
        Some(wheel_metrics)
    );

    // Reporting the same metrics again is a no-op (no revision churn).
    let revision = engine.revision();
    engine.report_source_metrics("assets/vehicles/wheel.glb", wheel_metrics);
    assert_eq!(engine.revision(), revision);
}

#[test]
fn snapshot_exposes_assembly_status_components_animation_and_measured_rows() {
    let mut engine = engine_with_libraries();
    engine.load_assembly_json("robot.full").unwrap();
    engine
        .mark_assembly_component_ready("robot.full", "torso")
        .unwrap();
    engine
        .mark_assembly_component_failed("robot.full", "spare", "wheel spawn failed")
        .unwrap();
    engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.full","group":"idle","clip":3,"time":2.0}"#,
        )
        .unwrap();

    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(value["entities"][0]["kind"], json!("assembly"));
    let assembly = &value["entities"][0]["assembly"];
    assert_eq!(assembly["definitionId"], json!("robot.full"));
    assert_eq!(assembly["status"], json!("failed"));
    assert_eq!(assembly["componentCount"], json!(5));
    let components = assembly["components"].as_array().unwrap();
    assert_eq!(components.len(), 5);
    assert_eq!(components[0]["key"], json!("torso"));
    assert_eq!(components[0]["status"], json!("ready"));
    let spare = components
        .iter()
        .find(|component| component["key"] == json!("spare"))
        .unwrap();
    assert_eq!(spare["status"], json!("failed"));
    assert_eq!(spare["error"], json!("wheel spawn failed"));
    let head = components
        .iter()
        .find(|component| component["key"] == json!("head"))
        .unwrap();
    assert_eq!(head["group"], json!("idle"));
    assert_eq!(head["animation"]["clip"], json!(3));
    assert_eq!(head["animation"]["play"], json!(true));
    assert_eq!(head["animation"]["repeat"], json!(true));
    assert_eq!(head["animation"]["speed"], json!(2.0));
    assert_eq!(head["animation"]["time"], json!(2.0));
    assert_eq!(head["animation"]["generation"], json!(1));
    // Measured rows stay absent until the adapter reports them.
    assert!(head.get("measured").is_none());

    // The model row carries the same status/components, and procedural rows never
    // gain an `assembly` field.
    assert_eq!(value["models"][0]["assembly"]["status"], json!("failed"));
    engine.load_model_json(&procedural_model()).unwrap();
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert!(value["models"][1].get("assembly").is_none());
    assert!(value["models"][1].get("asset").is_none());
}

fn procedural_model() -> String {
    json!({
        "schema": "cinematic.model/v1",
        "id": "prop.cube",
        "name": "Cube",
        "root": { "geometry": { "kind": "cuboid", "size": [1.0, 1.0, 1.0] } }
    })
    .to_string()
}

#[test]
fn load_by_raw_document_registers_then_instantiates() {
    let mut engine = EngineState::new();
    for asset in [body_asset(), head_asset(), wheel_asset()] {
        engine.register_asset_library_json(&asset).unwrap();
    }
    engine
        .register_assembly_library_json(&wheels_assembly())
        .unwrap();
    // Raw document loads register the definition and load one instance.
    let id = engine.load_assembly_json(&full_assembly()).unwrap();
    assert_eq!(id, "robot.full");
    assert_eq!(engine.library().assembly_count(), 2);
    assert_eq!(engine.models().len(), 1);

    // Duplicate instance ids are rejected without a second root.
    let error = engine.load_assembly_json(&full_assembly()).unwrap_err();
    assert!(matches!(
        error,
        EngineError::Model(cinematic_core::ModelError::DuplicateModelId { .. })
    ));
    assert_eq!(engine.models().len(), 1);

    // Loading by library id after unload reuses the registered definition.
    engine.unload_model("robot.full").unwrap();
    let id = engine.load_assembly_json("robot.full").unwrap();
    assert_eq!(id, "robot.full");
}

#[test]
fn parsed_asset_library_accepts_the_validated_manifest_shape() {
    // The asset library registrar reuses the asset parser/validator; this pins the
    // conversion from `AssetFile` into a registered definition.
    let file = parse_asset_json(&wheel_asset()).unwrap();
    assert_eq!(file.id, "library.wheel");
    assert_eq!(file.source.uri, "assets/vehicles/wheel.glb");
    let mut assembly: AssemblyFile = parse_assembly_json(&wheels_assembly()).unwrap();
    assembly.name = "Robot Wheels v2".to_owned();
    assert_eq!(assembly.components.len(), 2);
}

// T39 finding 4: the authored-map cap is per definition; nested resolution merges
// referenced groups into one instance, so the cap must ALSO hold on the resolved
// set. A depth-2 pair of legal definitions cannot smuggle 65 groups into runtime
// state.
#[test]
fn resolved_nested_group_cap_is_enforced() {
    fn grouped_definition(id: &str, group_count: usize) -> String {
        let components: Vec<Value> = (0..group_count)
            .map(|index| {
                json!({
                    "name": format!("leaf-{index}"),
                    "asset": "library.wheel",
                    "animation_group": format!("g{index}")
                })
            })
            .collect();
        json!({
            "schema": "cinematic.assembly/v1",
            "id": id,
            "name": id,
            "components": components
        })
        .to_string()
    }
    fn top_definition(id: &str, nested: &str) -> String {
        json!({
            "schema": "cinematic.assembly/v1",
            "id": id,
            "name": id,
            "components": [
                { "name": "nested", "assembly": nested },
                { "name": "solo", "asset": "library.wheel", "animation_group": "solo" }
            ]
        })
        .to_string()
    }

    let mut engine = EngineState::new();
    engine.register_asset_library_json(&wheel_asset()).unwrap();

    // 63 nested groups + the top-level leaf's group = exactly MAX_ASSEMBLY_GROUPS.
    engine
        .register_assembly_library_json(&grouped_definition("robot.n63", 63))
        .unwrap();
    engine
        .register_assembly_library_json(&top_definition("robot.ok", "robot.n63"))
        .unwrap();
    let id = engine.load_assembly_json("robot.ok").unwrap();
    let descriptor = model(&engine).assembly.as_ref().unwrap();
    assert_eq!(descriptor.groups.len(), MAX_ASSEMBLY_GROUPS);
    assert_eq!(descriptor.leaves.len(), 64);
    engine.unload_model(&id).unwrap();

    // 64 nested groups + the top-level leaf's group = 65: both definitions pass
    // per-definition validation, yet the resolved instance is capped.
    engine
        .register_assembly_library_json(&grouped_definition("robot.n64", 64))
        .unwrap();
    engine
        .register_assembly_library_json(&top_definition("robot.too-many-groups", "robot.n64"))
        .unwrap();
    let error = engine
        .load_assembly_json("robot.too-many-groups")
        .unwrap_err();
    match error {
        EngineError::Assembly(AssemblyError::TooManyGroups { id, count, max }) => {
            assert_eq!(id, "robot.too-many-groups");
            assert_eq!(count, 65);
            assert_eq!(max, 64);
        }
        other => panic!("expected resolved group cap error, got {other:?}"),
    }
    assert!(engine.models().is_empty());
}

// T39 finding 6: a raw document that fails resolution must not stay registered,
// so a corrected document with the same id can be loaded (and the failed attempt
// leaves the catalog/revision untouched).
#[test]
fn raw_load_failure_is_atomic_and_same_id_retry_succeeds() {
    let mut engine = engine_with_libraries();
    let revision = engine.catalog_revision();
    let broken = json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.raw-retry",
        "name": "Raw Retry",
        "components": [
            { "name": "body", "asset": "library.body" },
            { "name": "missing", "asset": "library.absent" }
        ]
    })
    .to_string();
    let error = engine.load_assembly_json(&broken).unwrap_err();
    assert!(matches!(
        error,
        EngineError::Assembly(AssemblyError::UnknownLibraryAsset { .. })
    ));
    // Nothing was registered or instantiated by the failed attempt.
    assert!(engine.library().assembly("robot.raw-retry").is_none());
    assert!(engine.models().is_empty());
    assert_eq!(engine.catalog_revision(), revision);

    // The corrected same-id document resolves and commits the definition.
    let corrected = json!({
        "schema": "cinematic.assembly/v1",
        "id": "robot.raw-retry",
        "name": "Raw Retry",
        "components": [
            { "name": "body", "asset": "library.body" },
            { "name": "head", "asset": "library.head" }
        ]
    })
    .to_string();
    let id = engine.load_assembly_json(&corrected).unwrap();
    assert_eq!(id, "robot.raw-retry");
    assert!(engine.library().assembly("robot.raw-retry").is_some());
    assert_eq!(engine.models().len(), 1);
    assert_eq!(
        engine.assembly_status("robot.raw-retry"),
        Some(AssetStatus::Pending)
    );
}

// T39 finding 7: an internally tagged serde enum cannot use `deny_unknown_fields`,
// so a typo like "timee" would otherwise be silently dropped and the command would
// look like a valid partial update. Rejection must leave playback untouched.
#[test]
fn animation_commands_reject_unknown_fields() {
    let mut engine = engine_with_libraries();
    let id = engine.load_assembly_json("robot.base").unwrap();
    let before = engine.assembly_playback(&id).unwrap();
    let error = engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.base","component":"head","clip":1,"timee":0.5}"#,
        )
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "invalid control command: unknown animation command field \"timee\""
    );
    assert_eq!(engine.assembly_playback(&id).unwrap(), before);

    // The correctly spelled command applies and bumps the seek generation.
    engine
        .animation_command_json(
            r#"{"action":"set_animation","target":"robot.base","component":"head","clip":1,"time":0.5}"#,
        )
        .unwrap();
    let after = engine.assembly_playback(&id).unwrap();
    assert_eq!(after.get("head").unwrap().clip, Some(1));
    assert_eq!(after.get("head").unwrap().time, Some(0.5));
    assert_eq!(after.get("head").unwrap().generation, 1);
}

// T39 finding 5: non-terminal adapter problems are visible as leaf warnings
// (readiness unchanged, snapshot field present) and can be cleared; warnings on
// unknown ids/components are rejected instead of silently stored.
#[test]
fn component_warnings_are_visible_in_snapshots_without_changing_readiness() {
    let mut engine = engine_with_libraries();
    engine.load_assembly_json("robot.base").unwrap();
    engine
        .mark_assembly_component_ready("robot.base", "head")
        .unwrap();
    assert_eq!(
        engine.assembly_component_status("robot.base", "head"),
        Some(AssetStatus::Ready)
    );
    assert_eq!(
        engine.assembly_component_warning("robot.base", "head"),
        None
    );

    let warning = "animation clip 7 is missing from assets/people/head.glb";
    engine
        .set_assembly_component_warning("robot.base", "head", Some(warning))
        .unwrap();
    // Readiness is not a warning: the leaf stays ready.
    assert_eq!(
        engine.assembly_component_status("robot.base", "head"),
        Some(AssetStatus::Ready)
    );
    assert_eq!(
        engine.assembly_component_warning("robot.base", "head"),
        Some(warning)
    );
    // Identical repeated reports are a no-op (no revision churn).
    let revision = engine.revision();
    engine
        .set_assembly_component_warning("robot.base", "head", Some(warning))
        .unwrap();
    assert_eq!(engine.revision(), revision);

    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    let head = value["entities"][0]["assembly"]["components"]
        .as_array()
        .unwrap()
        .iter()
        .find(|component| component["key"] == json!("head"))
        .unwrap();
    assert_eq!(head["status"], json!("ready"));
    assert_eq!(head["warning"], json!(warning));
    assert!(head.get("error").is_none());

    // Clearing removes the snapshot field; a failure also clears the warning.
    engine
        .set_assembly_component_warning("robot.base", "head", None)
        .unwrap();
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    let head = value["entities"][0]["assembly"]["components"]
        .as_array()
        .unwrap()
        .iter()
        .find(|component| component["key"] == json!("head"))
        .unwrap();
    assert!(head.get("warning").is_none());

    engine
        .set_assembly_component_warning("robot.base", "body", Some(warning))
        .unwrap();
    engine
        .mark_assembly_component_failed("robot.base", "body", "failed to load body")
        .unwrap();
    assert_eq!(
        engine.assembly_component_warning("robot.base", "body"),
        None
    );
    assert_eq!(
        engine.assembly_component_error("robot.base", "body"),
        Some("failed to load body")
    );

    assert!(matches!(
        engine.set_assembly_component_warning("robot.base", "absent", Some(warning)),
        Err(EngineError::UnknownAssemblyComponent { .. })
    ));
    assert!(matches!(
        engine.set_assembly_component_warning("robot.absent", "head", Some(warning)),
        Err(EngineError::UnknownAssembly { .. })
    ));
}

// T39 finding 7: every catalog load stamps a monotonic registration, including
// procedural models, so the renderer can detect a same-id unload+reload in one
// tick. The stamp is renderer-only and never serialized.
#[test]
fn every_registration_stamps_a_monotonic_registration() {
    let mut engine = engine_with_libraries();
    let procedural = engine.load_model_json(&procedural_model()).unwrap();
    let asset = engine.load_asset_json(&body_asset()).unwrap();
    let assembly = engine.load_assembly_json("robot.base").unwrap();
    let registrations: Vec<(String, u64)> = engine
        .models()
        .iter()
        .map(|model| (model.id.clone(), model.registration))
        .collect();
    assert_eq!(
        registrations,
        vec![
            (procedural.clone(), 1),
            (asset.clone(), 2),
            (assembly.clone(), 3),
        ]
    );
    // The assembly descriptor generation stays an independent per-format counter.
    let assembly_model = engine
        .models()
        .iter()
        .find(|model| model.id == assembly)
        .unwrap();
    assert_eq!(assembly_model.assembly.as_ref().unwrap().generation, 1);

    engine.unload_model(&procedural).unwrap();
    engine.load_model_json(&procedural_model()).unwrap();
    let reloaded = engine
        .models()
        .iter()
        .find(|model| model.id == procedural)
        .unwrap();
    assert_eq!(reloaded.registration, 4);
    // Registration is renderer-only state and must not leak into model JSON.
    let serialized = serde_json::to_value(reloaded).unwrap();
    assert!(serialized.get("registration").is_none());
}
