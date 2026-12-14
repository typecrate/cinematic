// Portable engine-state tests: selection, possession, movement, camera modes,
// request queue, snapshots. No Bevy, no GPU, no browser.
use cinematic_core::{
    ControlRequest, EngineError, EngineState, EngineStatus, MovementInput, ViewMode,
};
use serde_json::{Value, json};

fn model_json(id: &str, translation: [f64; 3], controllable: bool) -> String {
    json!({
        "schema": "cinematic.model/v1",
        "id": id,
        "name": "Test Prop",
        "group": "props",
        "root": {
            "name": "body",
            "geometry": {"kind": "cuboid", "size": [2.0, 2.0, 2.0]},
            "transform": {
                "translation": translation,
                "rotation_deg": [0.0, 0.0, 0.0],
                "scale": [1.0, 1.0, 1.0]
            },
            "controllable": controllable
        }
    })
    .to_string()
}

fn loaded_engine() -> EngineState {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&model_json("prop.test", [10.0, 0.0, 0.0], true))
        .unwrap();
    engine
}

fn assert_close(actual: [f32; 3], expected: [f32; 3], tolerance: f32) {
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected[axis]).abs() <= tolerance,
            "axis {axis}: {actual:?} != {expected:?}"
        );
    }
}

fn entity(engine: &EngineState, id: &str) -> Value {
    engine
        .entity_summary(id)
        .map(|summary| serde_json::to_value(summary).unwrap())
        .unwrap()
}

#[test]
fn load_model_creates_selectable_entity_summary_and_auto_frames_scene() {
    let engine = loaded_engine();
    let snapshot = engine.snapshot();

    assert_eq!(snapshot.schema, "cinematic.snapshot/v1");
    assert_eq!(snapshot.status, "idle");
    assert_eq!(snapshot.entity_count, 1);
    assert_eq!(snapshot.catalog_revision, 1);
    assert_eq!(snapshot.view, "orbit");
    assert_eq!(snapshot.selected, None);
    assert_eq!(snapshot.controlled, None);
    assert_eq!(snapshot.entities.len(), 1);
    assert_eq!(snapshot.models.len(), 1);
    assert_eq!(snapshot.models[0].id, "prop.test");
    assert_eq!(snapshot.models[0].group, "props");
    assert_eq!(snapshot.models[0].vertices, 24);
    assert_eq!(snapshot.models[0].triangles, 12);
    assert_eq!(snapshot.models[0].parts, 1);
    assert!(snapshot.models[0].loaded);

    let entity = &snapshot.entities[0];
    assert_eq!(entity.id, "prop.test");
    assert_eq!(entity.name, "Test Prop");
    assert_eq!(entity.group, "props");
    assert_eq!(entity.kind, "model");
    assert!(entity.controllable);
    assert_eq!(entity.position, [10.0, 0.0, 0.0]);
    assert_eq!(entity.rotation_y_deg, 0.0);
    assert_eq!(entity.bounds.center, [10.0, 0.0, 0.0]);
    assert_eq!(entity.bounds.radius, 3.0_f32.sqrt());
    assert_eq!(entity.metrics.vertices, 24);
    assert_eq!(entity.metrics.triangles, 12);
    assert_eq!(entity.metrics.parts, 1);
    assert_eq!(entity.parts[0].name, "body");
    assert_eq!(entity.parts[0].path, "prop.test/body");
    assert_eq!(entity.parts[0].vertices, 24);
    assert_eq!(entity.parts[0].triangles, 12);

    // First load re-frames the union of authored bounds: camera target is the
    // entity center, distance = 3*radius + 2, default 35°/22° orbit angles.
    assert_eq!(snapshot.camera.target, [10.0, 0.0, 0.0]);
    assert!((snapshot.camera.distance - (3.0 * 3.0_f32.sqrt() + 2.0)).abs() < 1.0e-5);
    assert_eq!(snapshot.camera.yaw_deg, 35.0);
    assert_eq!(snapshot.camera.pitch_deg, 22.0);
    let expected_x =
        10.0 + snapshot.camera.distance * 22.0_f32.to_radians().cos() * 35.0_f32.to_radians().sin();
    let expected_z =
        snapshot.camera.distance * 22.0_f32.to_radians().cos() * 35.0_f32.to_radians().cos();
    assert!((snapshot.camera.position[0] - expected_x).abs() < 1.0e-4);
    assert!((snapshot.camera.position[2] - expected_z).abs() < 1.0e-4);

    // Loading a second model before any user interaction re-frames the union.
    let mut engine = engine;
    engine
        .load_model_json(&model_json("prop.other", [-10.0, 0.0, 0.0], true))
        .unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.entity_count, 2);
    assert_eq!(snapshot.camera.target, [0.0, 0.0, 0.0]);
    assert_eq!(engine.catalog_revision(), 2);
}

#[test]
fn unknown_entities_and_views_return_explicit_errors_and_error_snapshot() {
    let mut engine = loaded_engine();
    let before = engine.revision();

    let error = engine
        .apply(ControlRequest::Select {
            id: "missing.entity".to_owned(),
        })
        .unwrap_err();
    assert_eq!(
        error,
        EngineError::UnknownEntity {
            id: "missing.entity".to_owned()
        }
    );
    assert!(engine.revision() > before);
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.selected, None);
    assert_eq!(
        snapshot.last_error.as_deref(),
        Some("unknown entity \"missing.entity\"")
    );

    let error = engine
        .apply(ControlRequest::TakeControl {
            id: "missing.entity".to_owned(),
        })
        .unwrap_err();
    assert!(matches!(error, EngineError::UnknownEntity { .. }));

    let error = engine.set_view("sideways").unwrap_err();
    assert_eq!(
        error,
        EngineError::InvalidView {
            view: "sideways".to_owned()
        }
    );
    assert_eq!(engine.view(), ViewMode::Orbit);

    // A valid action clears the previous error so the dashboard can recover.
    engine
        .apply(ControlRequest::Select {
            id: "prop.test".to_owned(),
        })
        .unwrap();
    assert_eq!(engine.snapshot().last_error, None);
}

#[test]
fn take_control_moves_forward_turns_and_strafes_in_world_units() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    assert_eq!(engine.controlled_id(), Some("prop.test"));
    assert_eq!(engine.selected_id(), Some("prop.test"));
    // Taking control from the default orbit view enters the chase camera.
    assert_eq!(engine.view(), ViewMode::Follow);

    // The per-tick dt cap is 250 ms; use four ticks to advance one second.
    // W: heading 0 faces +Z, 5 u/s => 1.25 units per 250 ms tick.
    let mut host = MovementInput {
        forward: 1.0,
        ..Default::default()
    };
    engine.advance(0.25, host);
    let summary = engine.entity_summary("prop.test").unwrap();
    assert_eq!(summary.position, [10.0, 0.0, 1.25]);

    // A: strafe right is -X at heading 0, 3.5 u/s => 0.875 units per tick.
    host = MovementInput {
        strafe: 1.0,
        ..Default::default()
    };
    engine.advance(0.25, host);
    let summary = engine.entity_summary("prop.test").unwrap();
    assert_close(summary.position, [9.125, 0.0, 1.25], 1.0e-5);

    // Turn 90° left over four ticks, then W moves along +X.
    host = MovementInput {
        turn: 1.0,
        ..Default::default()
    };
    for _ in 0..4 {
        engine.advance(0.25, host);
    }
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().rotation_y_deg,
        90.0
    );
    host = MovementInput {
        forward: 1.0,
        ..Default::default()
    };
    engine.advance(0.25, host);
    let summary = engine.entity_summary("prop.test").unwrap();
    assert_close(summary.position, [10.375, 0.0, 1.25], 1.0e-5);

    // dt is clamped to 250 ms: a backgrounded tab cannot teleport the prop.
    engine.advance(10.0, host);
    let summary = engine.entity_summary("prop.test").unwrap();
    assert_close(summary.position, [11.625, 0.0, 1.25], 1.0e-5);

    // No controlled entity => advance is a no-op (revision stays put).
    engine.release_control().unwrap();
    let revision = engine.revision();
    engine.advance(1.0, host);
    assert_eq!(engine.revision(), revision);
}

#[test]
fn wrapper_analog_movement_is_persistent_and_summed_with_host_input() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    engine
        .set_movement(MovementInput {
            forward: 0.5,
            ..Default::default()
        })
        .unwrap();
    // Analog persists across ticks: 0.5 * 5 u/s * 0.25 s = 0.625 units.
    engine.advance(0.25, MovementInput::default());
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().position,
        [10.0, 0.0, 0.625]
    );
    // Host + analog sum then clamp at 1.0: 1.25 units, not 1.875.
    engine.advance(
        0.25,
        MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().position,
        [10.0, 0.0, 1.875]
    );
    // Invalid (NaN) wrapper input is rejected without changing state.
    let error = engine
        .set_movement(MovementInput {
            forward: f32::NAN,
            ..Default::default()
        })
        .unwrap_err();
    assert!(matches!(
        error,
        EngineError::InvalidInput {
            field: "movement",
            ..
        }
    ));
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().position,
        [10.0, 0.0, 1.875]
    );
}

#[test]
fn follow_and_pov_cameras_use_entity_center_and_heading() {
    let mut engine = loaded_engine();
    engine.select("prop.test").unwrap();
    engine.set_view("follow").unwrap();
    assert_eq!(engine.view(), ViewMode::Follow);
    let camera = engine.camera();
    let radius = 3.0_f32.sqrt();
    let distance = 3.0 * radius + 2.0;
    let lift = (distance * 0.3).clamp(1.0, 20.0);
    assert_close(camera.target, [10.0, 0.0, 0.0], 1.0e-5);
    assert_close(camera.position, [10.0, lift, -distance], 1.0e-5);

    engine.set_view("pov").unwrap();
    assert_eq!(engine.view(), ViewMode::Pov);
    let camera = engine.camera();
    // Eye height = clamp(2 * 0.18, 0.35, 2.5) = 0.36, 0.2 forward of center.
    assert_close(camera.position, [10.0, 0.36, 0.2], 1.0e-6);
    assert_close(camera.target, [10.0, 0.36, 10.2], 1.0e-6);
    assert_eq!(camera.distance, 0.0);
}

#[test]
fn follow_or_pov_without_selection_or_control_is_rejected() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&model_json("prop.test", [0.0, 0.0, 0.0], true))
        .unwrap();
    let error = engine.set_view("follow").unwrap_err();
    assert_eq!(error, EngineError::ViewRequiresTarget { view: "follow" });
    let error = engine.set_view("pov").unwrap_err();
    assert_eq!(error, EngineError::ViewRequiresTarget { view: "pov" });
    assert_eq!(engine.view(), ViewMode::Orbit);
}

#[test]
fn orbit_zoom_pitch_clamps_and_mode_restrictions() {
    let mut engine = loaded_engine();
    engine.select("prop.test").unwrap();

    let before = engine.camera();
    engine.orbit(10.0, 5.0).unwrap();
    let after = engine.camera();
    assert!((after.yaw_deg - 37.8).abs() < 1.0e-4);
    assert!((after.pitch_deg - 23.4).abs() < 1.0e-4);
    assert_ne!(before.position, after.position);

    engine.orbit(0.0, 10_000.0).unwrap();
    assert_eq!(engine.camera().pitch_deg, 85.0);
    engine.orbit(0.0, -10_000.0).unwrap();
    assert_eq!(engine.camera().pitch_deg, -85.0);

    let distance = engine.camera().distance;
    engine.zoom(1.0).unwrap();
    assert!((engine.camera().distance - distance * 0.88).abs() < 1.0e-5);
    engine.zoom(100.0).unwrap();
    assert_eq!(engine.camera().distance, 0.6);
    engine.zoom(-100.0).unwrap();
    assert_eq!(engine.camera().distance, 4_000.0);

    let error = engine.orbit(f32::NAN, 0.0).unwrap_err();
    assert!(matches!(
        error,
        EngineError::InvalidInput {
            field: "orbit delta",
            ..
        }
    ));

    // Follow/POV: orbit updates stored angles without error; zoom changes the
    // follow distance, and is a POV no-op (never a wheel-handler exception).
    engine.set_view("follow").unwrap();
    // Reset distance to the frame distance (the earlier zoom test left it at the
    // 4000-unit cap, where zooming out would clamp and hide the ratio assertion).
    engine.reset_camera().unwrap();
    let follow_yaw = engine.camera().yaw_deg;
    engine.orbit(1.0, 1.0).unwrap();
    assert!((engine.camera().yaw_deg - (follow_yaw + 0.28)).abs() < 1.0e-5);
    let follow_distance = engine.camera().distance;
    engine.zoom(-1.0).unwrap();
    assert!((engine.camera().distance - follow_distance / 0.88).abs() < 1.0e-5);
    engine.set_view("pov").unwrap();
    let pov_distance = engine.camera().distance;
    engine.zoom(1.0).unwrap();
    assert_eq!(engine.camera().distance, pov_distance);
    let error = engine.zoom(f32::INFINITY).unwrap_err();
    assert!(matches!(
        error,
        EngineError::InvalidInput {
            field: "zoom amount",
            ..
        }
    ));
}

#[test]
fn release_keeps_selection_until_clear_selection_falls_back_to_orbit() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    engine.set_view("pov").unwrap();
    engine
        .set_movement(MovementInput {
            forward: 1.0,
            ..Default::default()
        })
        .unwrap();

    engine.release_control().unwrap();
    assert_eq!(engine.controlled_id(), None);
    assert_eq!(engine.selected_id(), Some("prop.test"));
    assert_eq!(engine.view(), ViewMode::Pov);
    // Movement analog resets on release: subsequent ticks do not move the prop.
    let position = engine.entity_summary("prop.test").unwrap().position;
    engine.advance(1.0, MovementInput::default());
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().position,
        position
    );

    engine.clear_selection().unwrap();
    assert_eq!(engine.selected_id(), None);
    assert_eq!(engine.view(), ViewMode::Orbit);
    assert_eq!(engine.camera().target, [10.0, 0.0, 0.0]);
}

#[test]
fn release_after_pov_clear_selection_restores_scene_framed_orbit() {
    // Regression: clear_selection while still controlling keeps POV (controlled is
    // a valid target), then release_control removes the last target. The refresh
    // fallback must restore scene framing instead of keeping POV's distance=0 and
    // a stale far-away look target.
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    engine.set_view("pov").unwrap();
    assert_eq!(engine.camera().distance, 0.0);

    engine.clear_selection().unwrap();
    // Possession still supplies the POV target, so the camera stays in POV.
    assert_eq!(engine.controlled_id(), Some("prop.test"));
    assert_eq!(engine.selected_id(), None);
    assert_eq!(engine.view(), ViewMode::Pov);

    engine.release_control().unwrap();
    assert_eq!(engine.controlled_id(), None);
    assert_eq!(engine.view(), ViewMode::Orbit);
    let camera = engine.camera();
    assert_eq!(camera.target, [10.0, 0.0, 0.0]);
    let expected_distance = 3.0 * 3.0_f32.sqrt() + 2.0;
    assert!(camera.distance.is_finite() && camera.distance > 0.0);
    assert!((camera.distance - expected_distance).abs() < 1.0e-5);
    assert!(camera.position.iter().all(|axis| axis.is_finite()));
}

#[test]
fn snapshot_ready_requires_renderer_first_frame_marker() {
    let mut engine = loaded_engine();
    let snapshot = engine.snapshot();
    assert!(!snapshot.ready);
    let revision = engine.revision();

    engine.mark_frame_ready();
    assert!(engine.snapshot().ready);
    assert_eq!(engine.revision(), revision + 1);

    // Idempotent: later adapter ticks do not churn the revision.
    engine.mark_frame_ready();
    assert_eq!(engine.revision(), revision + 1);
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(value["ready"], true);
    assert_eq!(value["models"].as_array().map(Vec::len), Some(1));
}

#[test]
fn not_controllable_roots_reject_possession_but_remain_selectable() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&model_json("prop.locked", [0.0, 0.0, 0.0], false))
        .unwrap();
    engine.select("prop.locked").unwrap();
    let error = engine.take_control("prop.locked").unwrap_err();
    assert_eq!(
        error,
        EngineError::NotControllable {
            id: "prop.locked".to_owned()
        }
    );
    assert_eq!(engine.controlled_id(), None);
    assert!(!engine.snapshot().entities[0].controllable);
}

#[test]
fn reset_camera_reframes_selected_entity_and_restores_orbit_angles() {
    let mut engine = loaded_engine();
    engine.select("prop.test").unwrap();
    engine.orbit(40.0, 40.0).unwrap();
    engine.zoom(5.0).unwrap();
    engine.reset_camera().unwrap();
    let camera = engine.camera();
    assert_eq!(camera.target, [10.0, 0.0, 0.0]);
    assert_eq!(camera.yaw_deg, 35.0);
    assert_eq!(camera.pitch_deg, 22.0);
    assert!((camera.distance - (3.0 * 3.0_f32.sqrt() + 2.0)).abs() < 1.0e-5);
}

#[test]
fn request_queue_is_fifo_and_reports_pending_count() {
    let mut engine = loaded_engine();
    engine.enqueue(ControlRequest::Select {
        id: "prop.test".to_owned(),
    });
    engine.enqueue(ControlRequest::TakeControl {
        id: "prop.test".to_owned(),
    });
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.pending_requests, 2);
    assert_eq!(snapshot.selected, None);
    assert_eq!(engine.apply_pending().len(), 0);
    assert_eq!(engine.pending_requests(), 0);
    assert_eq!(engine.selected_id(), Some("prop.test"));
    assert_eq!(engine.controlled_id(), Some("prop.test"));
}

#[test]
fn command_json_parses_actions_and_surfaces_parse_errors() {
    let mut engine = loaded_engine();
    engine
        .command_json(r#"{"action":"select","id":"prop.test"}"#)
        .unwrap();
    engine
        .command_json(r#"{"action":"set_view","view":"pov"}"#)
        .unwrap();
    assert_eq!(engine.selected_id(), Some("prop.test"));
    assert_eq!(engine.view(), ViewMode::Pov);

    // Partial movement payloads default omitted axes to zero.
    engine
        .command_json(r#"{"action":"set_movement","forward":0.25}"#)
        .unwrap();
    assert_eq!(
        engine.movement(),
        MovementInput {
            forward: 0.25,
            strafe: 0.0,
            turn: 0.0
        }
    );

    let error = engine.command_json(r#"{"action":"explode"}"#).unwrap_err();
    assert!(matches!(error, EngineError::InvalidCommand { .. }));
    let error = engine.command_json("{").unwrap_err();
    assert!(matches!(error, EngineError::InvalidCommand { .. }));
    let error = engine
        .command_json(r#"{"action":"select","id":"nope"}"#)
        .unwrap_err();
    assert!(matches!(error, EngineError::UnknownEntity { .. }));
}

#[test]
fn duplicate_model_load_fails_without_changing_catalog_revision() {
    let mut engine = loaded_engine();
    let revision = engine.catalog_revision();
    let error = engine
        .load_model_json(&model_json("prop.test", [0.0, 0.0, 0.0], true))
        .unwrap_err();
    assert_eq!(
        error,
        cinematic_core::ModelError::DuplicateModelId {
            id: "prop.test".to_owned()
        }
    );
    assert_eq!(engine.catalog_revision(), revision);
    assert_eq!(engine.snapshot().entity_count, 1);
    assert!(engine.snapshot().last_error.is_some());
}

#[test]
fn render_pose_rotates_around_authored_bounds_center_not_world_origin() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    // Turn 90° about +Y; bounds center is [10,0,0].
    for _ in 0..4 {
        engine.advance(
            0.25,
            MovementInput {
                turn: 1.0,
                ..Default::default()
            },
        );
    }
    let pose = engine.render_pose("prop.test").unwrap();
    // R(90°)*[10,0,0] = [0,0,-10]; T = center - R(center) = [10,0,10].
    assert_close(pose.translation, [10.0, 0.0, 10.0], 1.0e-5);
    assert_eq!(pose.rotation_y_deg, 90.0);
    assert_eq!(
        engine.entity_summary("prop.test").unwrap().position,
        [10.0, 0.0, 0.0]
    );
}

#[test]
fn snapshot_json_uses_camel_case_contract_and_running_status() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    engine.set_view("pov").unwrap();
    engine.set_status(EngineStatus::Running);
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();

    assert_eq!(value["schema"], "cinematic.snapshot/v1");
    assert_eq!(value["status"], "running");
    assert_eq!(value["entityCount"], 1);
    assert_eq!(value["catalogRevision"], 1);
    assert_eq!(value["selected"], "prop.test");
    assert_eq!(value["controlled"], "prop.test");
    assert_eq!(value["view"], "pov");
    assert_eq!(value["pendingRequests"], 0);
    assert_eq!(value["entities"][0]["id"], "prop.test");
    assert_eq!(value["entities"][0]["rotationYDeg"], 0.0);
    assert_eq!(value["entities"][0]["metrics"]["vertices"], 24);
    assert_eq!(value["entities"][0]["metrics"]["triangles"], 12);
    assert_eq!(value["entities"][0]["metrics"]["parts"], 1);
    assert_eq!(value["entities"][0]["parts"][0]["path"], "prop.test/body");
    assert_eq!(value["models"][0]["id"], "prop.test");
    assert_eq!(value["models"][0]["vertices"], 24);
    assert_eq!(value["models"][0]["triangles"], 12);
    assert_eq!(value["models"][0]["parts"], 1);
    assert_eq!(value["models"][0]["loaded"], true);
    assert!(value["camera"]["position"].is_array());
    assert_eq!(value["camera"]["yawDeg"], 35.0);
    assert_eq!(value["camera"]["pitchDeg"], 22.0);
    assert_eq!(value["movement"]["forward"], 0.0);

    let entity = entity(&engine, "prop.test");
    assert_eq!(entity["selected"], true);
    assert_eq!(entity["controlled"], true);
    assert_eq!(entity["kind"], "model");

    assert!(
        serde_json::to_string(&engine.entity_summary("prop.test").unwrap())
            .unwrap()
            .contains("\"rotationYDeg\"")
    );
}

#[test]
fn pause_tick_without_input_keeps_revision_stable() {
    let mut engine = loaded_engine();
    engine.take_control("prop.test").unwrap();
    let revision = engine.revision();
    engine.advance(0.016, MovementInput::default());
    assert_eq!(engine.revision(), revision);
    engine.advance(
        0.0,
        MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    assert_eq!(engine.revision(), revision);
}
