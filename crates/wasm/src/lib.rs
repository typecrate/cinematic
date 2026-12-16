// cinematic-wasm — the only JS-visible boundary.
//
// The exported class and every method are compiled ONLY for
// `wasm32-unknown-unknown`; a native build of this crate is an intentionally empty
// rlib, which keeps `cargo test --workspace` free of a browser/GPU/wasm runtime.
// All methods speak strings/numbers and JSON:
//   * load_model_json parses/generates through cinematic-core and returns the new
//     entity summary JSON (or throws a descriptive error),
//   * load_asset_json registers a cinematic.asset/v1 GLB manifest synchronously
//     (same return/error conventions). The Bevy adapter fetches/spawns the GLB
//     asynchronously; snapshots expose asset.status pending -> ready|failed. No
//     blocking promise, no Bevy type, no label/URI crossing this boundary,
//   * action methods build a ControlRequest, enqueue it, and drain immediately so
//     unknown ids/views throw synchronously while still exercising the same queue
//     the Bevy tick drains,
//   * snapshot_json never throws; if the shared state is poisoned it returns a
//     fixed error snapshot so the dashboard can display the failure.
//
// MOUNTING CONTRACT: the constructor builds AND starts the Bevy App (window canvas
// selector), because the existing TypeScript dashboard constructs the class and
// immediately loads models without calling an extra method. On wasm `App::run()`
// installs the winit event loop and returns immediately. Status is set to
// "running" before the loop starts, so the first snapshot never lies. After the
// constructor, models can still be loaded and controlled because only the shared
// EngineState is touched by this facade; the running App polls it every Update.
// `start()` is retained as an idempotent explicit-start hook for other hosts.
//
// No Bevy type crosses this boundary: the exported struct owns an opaque App and
// a core SharedEngine, and every return value is String/number/Result<_, JsValue>.
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod web {
    use cinematic_bevy::CinematicRuntime;
    use cinematic_core::{
        ControlRequest, EngineState, EngineStatus, SNAPSHOT_SCHEMA, SharedEngine, shared_engine,
    };
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct CinematicEngine {
        // The Bevy App is consumed into the wasm event loop by the constructor, so
        // only the shared core state remains here. CinematicRuntime keeps every
        // Bevy type out of this crate's source.
        shared: SharedEngine,
        running: bool,
    }

    #[wasm_bindgen]
    impl CinematicEngine {
        /// Build and mount the renderer app for a CSS selector
        /// (e.g. "#cinematic-canvas"). Mounting starts the wasm event loop: on wasm
        /// App::run returns immediately after installation. The canvas element must
        /// already exist in the document when this constructor is called.
        #[wasm_bindgen(constructor)]
        pub fn new(canvas_selector: &str) -> Result<CinematicEngine, JsValue> {
            let selector = canvas_selector.trim();
            if selector.is_empty() {
                return Err(js_error(
                    "constructor requires a non-empty CSS canvas selector",
                ));
            }
            let shared = shared_engine();
            {
                let mut engine = shared
                    .lock()
                    .map_err(|_| js_error("engine state mutex poisoned"))?;
                // Set running before installing the loop so a snapshot taken
                // immediately after construction reports a started engine.
                engine.set_status(EngineStatus::Running);
            }
            let runtime = CinematicRuntime::new(shared.clone(), Some(selector));
            // Non-blocking on wasm: installs the event loop, which owns the App.
            runtime.run();
            Ok(CinematicEngine {
                shared,
                running: true,
            })
        }

        /// Idempotent explicit-start hook. The constructor already mounted and
        /// started the loop; this returns Ok so hosts written against the older
        /// "construct then start" contract keep working.
        pub fn start(&self) -> Result<(), JsValue> {
            if self.running {
                Ok(())
            } else {
                Err(js_error("engine event loop was not initialized"))
            }
        }

        /// Parse + validate + generate a cinematic.model/v1 JSON document and append
        /// it to the catalog. Returns the entity summary object as JSON (same shape as
        /// snapshot.entities[]). The Bevy adapter spawns the meshes on its next tick.
        pub fn load_model_json(&self, model_json: &str) -> Result<String, JsValue> {
            let mut engine = self.lock()?;
            let id = engine
                .load_model_json(model_json)
                .map_err(|error| js_error(error.to_string()))?;
            let summary = engine
                .entity_summary(&id)
                .ok_or_else(|| js_error(format!("model \"{id}\" vanished after load")))?;
            serde_json::to_string(&summary)
                .map_err(|error| js_error(format!("failed to serialize entity summary: {error}")))
        }

        /// Parse + validate + register a cinematic.asset/v1 external GLB manifest and
        /// append its entity row (initially `asset.status = "pending"`). Returns the
        /// entity summary JSON using the same shape/conventions as
        /// `load_model_json`; errors throw the same `cinematic: ...` message style.
        ///
        /// This is synchronous registration only — exactly like the accepted core
        /// API. The renderer fetches/spawns the GLB asynchronously and reports
        /// pending -> ready|failed through snapshots; no blocking promise is exposed.
        /// Unknown/bad manifests leave the catalog, revision and asset map untouched.
        pub fn load_asset_json(&self, asset_json: &str) -> Result<String, JsValue> {
            let mut engine = self.lock()?;
            let id = engine
                .load_asset_json(asset_json)
                .map_err(|error| js_error(error.to_string()))?;
            let summary = engine
                .entity_summary(&id)
                .ok_or_else(|| js_error(format!("asset \"{id}\" vanished after load")))?;
            serde_json::to_string(&summary)
                .map_err(|error| js_error(format!("failed to serialize entity summary: {error}")))
        }

        /// Register one `cinematic.asset/v1` document as an assembly library
        /// definition by its authored `id`. Synchronous, no catalog row and no I/O;
        /// repeated registration of the identical document is idempotent. Returns
        /// the library id. Optional API: a stale wasm build keeps loading the older
        /// asset methods while the dashboard shows the assembly rebuild message.
        pub fn register_asset_library_json(&self, asset_json: &str) -> Result<String, JsValue> {
            let mut engine = self.lock()?;
            engine
                .register_asset_library_json(asset_json)
                .map_err(|error| js_error(error.to_string()))
        }

        /// Register one `cinematic.assembly/v1` document as a library definition by
        /// its authored `id` (references resolve at load, so order is irrelevant).
        pub fn register_assembly_library_json(
            &self,
            assembly_json: &str,
        ) -> Result<String, JsValue> {
            let mut engine = self.lock()?;
            engine
                .register_assembly_library_json(assembly_json)
                .map_err(|error| js_error(error.to_string()))
        }

        /// Load one assembly instance by library id or by supplying the assembly
        /// JSON document itself (registration-only catalogs pass their raw source;
        /// the trimmed value must start with '{' to be treated as a document).
        /// Returns the entity summary JSON exactly like `load_asset_json`; the
        /// additive snapshot `assembly` object then reports per-leaf readiness and
        /// desired animation state. Synchronous registration; the renderer spawns
        /// the composed leaves asynchronously.
        pub fn load_assembly_json(&self, assembly_json_or_id: &str) -> Result<String, JsValue> {
            let mut engine = self.lock()?;
            let id = engine
                .load_assembly_json(assembly_json_or_id)
                .map_err(|error| js_error(error.to_string()))?;
            let summary = engine
                .entity_summary(&id)
                .ok_or_else(|| js_error(format!("assembly \"{id}\" vanished after load")))?;
            serde_json::to_string(&summary)
                .map_err(|error| js_error(format!("failed to serialize entity summary: {error}")))
        }

        /// Apply one animation command:
        /// `{"action":"set_animation","target":"<instance id>","group"|"component":
        /// "...", "clip"?, "play"?, "repeat"?, "speed"?, "time"?}`. Desired state is
        /// shared by every leaf in the addressed group; `time` is a seek request.
        /// Errors for unknown targets/groups/components and invalid values; the
        /// scene/animation state is untouched on error.
        pub fn animation_command_json(&self, command_json: &str) -> Result<(), JsValue> {
            let mut engine = self.lock()?;
            engine
                .animation_command_json(command_json)
                .map_err(|error| js_error(error.to_string()))
        }

        /// Remove a loaded model root by id. Synchronous: on success the next
        /// snapshot has no entity/model row for it and catalogRevision advanced
        /// exactly once; the Bevy adapter despawns/releases the old scene on its
        /// next catalog rebuild. Unknown ids throw the same typed error shape as
        /// select/take_control and leave the scene unchanged (lastError is set).
        pub fn unload_model(&self, id: &str) -> Result<(), JsValue> {
            let mut engine = self.lock()?;
            engine
                .unload_model(id)
                .map_err(|error| js_error(error.to_string()))
        }

        /// Select a model root by entity id (also focuses/reframes the orbit camera).
        pub fn select(&self, id: &str) -> Result<(), JsValue> {
            self.apply(ControlRequest::Select { id: id.to_owned() })
        }

        /// Select and possess a model root. Movement is enabled via W/S/A/D in the
        /// Bevy host, or wrapper-fed set_movement/command_json axes.
        pub fn take_control(&self, id: &str) -> Result<(), JsValue> {
            self.apply(ControlRequest::TakeControl { id: id.to_owned() })
        }

        /// Stop possession but keep the selection (follow/POV can still view it).
        pub fn release_control(&self) -> Result<(), JsValue> {
            self.apply(ControlRequest::ReleaseControl)
        }

        /// Switch camera mode: "orbit", "follow", or "pov". follow/pov require a
        /// selected or controlled entity.
        pub fn set_view(&self, view: &str) -> Result<(), JsValue> {
            self.apply(ControlRequest::SetView {
                view: view.to_owned(),
            })
        }

        /// Orbit deltas are browser pointer pixels. Always stored; follow/POV ignore
        /// the current angles but keep them for the next orbit switch.
        pub fn orbit(&self, dx: f32, dy: f32) -> Result<(), JsValue> {
            self.apply(ControlRequest::Orbit { dx, dy })
        }

        /// Positive amount zooms in for orbit/follow. POV intentionally ignores it
        /// (Ok no-op) so a wheel over the canvas never throws.
        pub fn zoom(&self, amount: f32) -> Result<(), JsValue> {
            self.apply(ControlRequest::Zoom { amount })
        }

        pub fn reset_camera(&self) -> Result<(), JsValue> {
            self.apply(ControlRequest::ResetCamera)
        }

        /// Persistent analog movement summed with keyboard input, axes in [-1,1].
        /// Extra method (in addition to the agreed API): lets a dashboard drive a
        /// controlled entity without synthesizing key events.
        pub fn set_movement(&self, forward: f32, strafe: f32, turn: f32) -> Result<(), JsValue> {
            self.apply(ControlRequest::SetMovement {
                forward,
                strafe,
                turn,
            })
        }

        /// Start a registered cutscene by `cutscene.id` (not the source model id).
        /// Throws a descriptive error for unknown ids or while an entity is
        /// controlled, leaving the scene/camera untouched in both cases.
        pub fn play_cutscene(&self, id: &str) -> Result<(), JsValue> {
            self.apply(ControlRequest::PlayCutscene { id: id.to_owned() })
        }

        /// Freeze the timeline clock and release cinematic camera ownership. Throws
        /// when no cutscene is playing or paused (paused is an Ok no-op).
        pub fn pause_cutscene(&self) -> Result<(), JsValue> {
            self.apply(ControlRequest::PauseCutscene)
        }

        /// Resume a paused timeline. Throws while an entity is controlled or when no
        /// timeline is paused; release_control never auto-resumes.
        pub fn resume_cutscene(&self) -> Result<(), JsValue> {
            self.apply(ControlRequest::ResumeCutscene)
        }

        /// Scrub the active timeline, clamped to [0, duration]. Non-finite values
        /// throw. Paused scrubbing updates the visible camera frame.
        pub fn seek_cutscene(&self, time: f64) -> Result<(), JsValue> {
            self.apply(ControlRequest::SeekCutscene { time })
        }

        /// Restore the pre-cutscene camera/view and return to Idle. Safe no-op when
        /// no cutscene is active; never changes selection/possession.
        pub fn stop_cutscene(&self) -> Result<(), JsValue> {
            self.apply(ControlRequest::StopCutscene)
        }

        /// Aggregate command entry point, in addition to the individual methods.
        /// Accepts {"action":"select|clear_selection|take_control|release_control|
        /// set_view|orbit|zoom|reset_camera|set_movement|play_cutscene|
        /// pause_cutscene|resume_cutscene|seek_cutscene|stop_cutscene", ...}. Model
        /// loading is intentionally separate (load_model_json carries the document).
        pub fn command_json(&self, command_json: &str) -> Result<(), JsValue> {
            let mut engine = self.lock()?;
            engine
                .command_json(command_json)
                .map_err(|error| js_error(error.to_string()))
        }

        /// Current state/catalog/camera as UI-safe camelCase JSON. Never throws.
        pub fn snapshot_json(&self) -> String {
            match self.shared.lock() {
                Ok(engine) => engine.snapshot_json().unwrap_or_else(|error| {
                    fallback_snapshot(&format!("snapshot serialization failed: {error}"))
                }),
                Err(_) => fallback_snapshot("engine state mutex poisoned"),
            }
        }

        /// Status accessor for hosts that do not want to parse snapshot JSON.
        pub fn is_running(&self) -> bool {
            match self.shared.lock() {
                Ok(engine) => engine.status() == EngineStatus::Running,
                Err(_) => self.running,
            }
        }

        /// Queue + drain immediately. This is the real ControlRequest queue: the Bevy
        /// Update system also drains it, so async/external producers are supported.
        fn apply(&self, request: ControlRequest) -> Result<(), JsValue> {
            let mut engine = self.lock()?;
            engine
                .apply(request)
                .map_err(|error| js_error(error.to_string()))
        }

        fn lock(&self) -> Result<std::sync::MutexGuard<'_, EngineState>, JsValue> {
            self.shared
                .lock()
                .map_err(|_| js_error("engine state mutex poisoned"))
        }
    }

    fn js_error(message: impl AsRef<str>) -> JsValue {
        JsValue::from_str(&format!("cinematic: {}", message.as_ref()))
    }

    /// Fixed-shape fallback so the TS dashboard always receives valid JSON, even if
    /// Rust panicked while holding the state lock.
    fn fallback_snapshot(message: &str) -> String {
        let value = serde_json::json!({
            "schema": SNAPSHOT_SCHEMA,
            "status": "error",
            // The facade cannot know whether a renderer frame ran while the lock
            // is poisoned/unavailable, so never claim readiness in the fallback.
            "ready": false,
            "revision": 0,
            "catalogRevision": 0,
            "entityCount": 0,
            "selected": null,
            "controlled": null,
            "view": "orbit",
            "movement": {"forward": 0.0, "strafe": 0.0, "turn": 0.0},
            "camera": {
                "position": [0.0, 8.0, 26.0],
                "target": [0.0, 1.5, 0.0],
                "yawDeg": 35.0,
                "pitchDeg": 22.0,
                "distance": 26.0
            },
            "cutscene": {
                "id": null,
                "status": "idle",
                "time": 0.0,
                "duration": 0.0,
                "cameraActive": false,
                "unresolvedTargets": []
            },
            "entities": [],
            // Keep the same stable model-list field as EngineSnapshot so the TS
            // normalizer never sees a shape it cannot reconcile.
            "models": [],
            "pendingRequests": 0,
            "lastError": message
        });
        value.to_string()
    }
}
