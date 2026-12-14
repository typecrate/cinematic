// Renderer-neutral engine state: selection, possession, view, camera, movement,
// request queue, and the public snapshot.
//
// cinematic-bevy is the only consumer that ticks this every frame. cinematic-wasm
// mutates it directly from JS method calls (then immediately drains the queue so
// unknown ids can throw synchronously). All renderer-visible state lives here, so
// a future renderer only has to implement the same two reads:
//   * render_pose(entity_id)  -> root translation + Y rotation
//   * camera()                -> position + look target
// plus spawn the GeneratedPart meshes/materials returned by load_model_json.
//
// CONTROL SEMANTICS (also documented in models/README.md so model authors and the
// dashboard agree):
//   * orbit  — free camera around a target; default. Selecting an entity focuses it;
//              while controlling, the orbit target tracks the entity at fixed angles.
//   * follow — chase camera behind the selected/controlled entity's heading.
//   * pov    — eye-level camera at the selected/controlled entity, looking along its
//              heading. Possession is not required to view POV, but take_control is
//              what enables movement.
//   * W/S    — forward/reverse along heading; A/D — strafe right/left; ArrowLeft/
//              ArrowRight (or Q/E in the Bevy host) — turn. Wrapper-fed analog
//              movement is persistent and summed with host keyboard input, then
//              clamped to [-1,1] per axis.
//   * heading 0° faces +Z (right-handed, +Y up). Runtime heading rotates around the
//              authored bounds center, so possession never swings a placed model
//              around the world origin.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::catalog::ModelCatalog;
use crate::error::{EngineError, ModelError};
use crate::generate::heading_rotation_point;
use crate::math::{add, clamp_finite, wrap_degrees};
use crate::mesh::GeneratedModel;
use crate::schema::{SNAPSHOT_SCHEMA, sanitize_axis};

// Movement tuning. Chosen to be visible on a ~10-unit prop at 60 fps without
// feeling like a vehicle: 5 u/s forward, 3.5 u/s strafe, 90 deg/s turn.
pub const FORWARD_SPEED: f32 = 5.0;
pub const STRAFE_SPEED: f32 = 3.5;
pub const TURN_DEGREES_PER_SECOND: f32 = 90.0;
pub const ORBIT_DEGREES_PER_PIXEL: f32 = 0.28;
pub const ZOOM_FACTOR_PER_CLICK: f32 = 0.88;
pub const MIN_ZOOM_DISTANCE: f32 = 0.6;
pub const MAX_ZOOM_DISTANCE: f32 = 4_000.0;
pub const MIN_PITCH_DEG: f32 = -85.0;
pub const MAX_PITCH_DEG: f32 = 85.0;
// Bevy camera defaults clip at 1000; zoom is clamped to 4000 so the far plane is
// set explicitly by the adapter (see cinematic-bevy).
pub const CAMERA_NEAR: f32 = 0.1;
pub const CAMERA_FAR: f32 = 8_000.0;

/// Shared handle between the wasm facade and the renderer plugin. The wasm target
/// is single-threaded, but the same Arc<Mutex> type compiles natively so core and
/// adapter tests do not need cfg branches. Locks are always short (one frame of
/// state reads/writes); no Bevy resource is held across JS calls.
pub type SharedEngine = Arc<Mutex<EngineState>>;

/// Constructor used by cinematic-wasm and by native embedders.
pub fn shared_engine() -> SharedEngine {
    Arc::new(Mutex::new(EngineState::new()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewMode {
    Orbit,
    Follow,
    Pov,
}

impl ViewMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "orbit" => Some(Self::Orbit),
            "follow" => Some(Self::Follow),
            "pov" => Some(Self::Pov),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Orbit => "orbit",
            Self::Follow => "follow",
            Self::Pov => "pov",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineStatus {
    Idle,
    Running,
}

impl EngineStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Running => "running",
        }
    }
}

/// Persistent analog movement supplied by the dashboard/wrapper. Axes are clamped
/// to [-1,1] and summed with keyboard input at tick time.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovementInput {
    pub forward: f32,
    pub strafe: f32,
    pub turn: f32,
}

impl MovementInput {
    fn sanitized(self) -> Self {
        Self {
            forward: sanitize_axis(self.forward),
            strafe: sanitize_axis(self.strafe),
            turn: sanitize_axis(self.turn),
        }
    }

    fn is_zero(self) -> bool {
        self.forward == 0.0 && self.strafe == 0.0 && self.turn == 0.0
    }

    fn combined(analog: Self, host: Self) -> Self {
        let analog = analog.sanitized();
        let host = host.sanitized();
        Self {
            forward: (analog.forward + host.forward).clamp(-1.0, 1.0),
            strafe: (analog.strafe + host.strafe).clamp(-1.0, 1.0),
            turn: (analog.turn + host.turn).clamp(-1.0, 1.0),
        }
    }
}

/// One queued control action. Serialized as `{"action":"...", ...}` so
/// `command_json` and the individual wasm methods share a single implementation.
/// Unknown fields are ignored by design; unknown actions are a parse error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ControlRequest {
    Select {
        id: String,
    },
    ClearSelection,
    TakeControl {
        id: String,
    },
    ReleaseControl,
    SetView {
        view: String,
    },
    Orbit {
        dx: f32,
        dy: f32,
    },
    Zoom {
        amount: f32,
    },
    ResetCamera,
    /// Partial updates are allowed: omitted axes are zero, so a wrapper can send
    /// only `{"action":"set_movement","forward":1}`.
    SetMovement {
        #[serde(default)]
        forward: f32,
        #[serde(default)]
        strafe: f32,
        #[serde(default)]
        turn: f32,
    },
}

impl ControlRequest {
    /// Parse the aggregate `command_json` payload.
    pub fn parse(json: &str) -> Result<Self, EngineError> {
        serde_json::from_str(json).map_err(|err| EngineError::InvalidCommand {
            message: err.to_string(),
        })
    }
}

/// Per-model runtime placement relative to the authored scene geometry. Offset is
/// in world units; heading is degrees around +Y, pivoting at the authored bounds
/// center so a model never swings around the world origin.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimePose {
    pub offset: [f32; 3],
    pub heading_deg: f32,
}

/// Exact transform the renderer adapter must apply to the model root entity:
/// translation plus a Y rotation. Mesh vertices remain in authored coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPose {
    pub translation: [f32; 3],
    pub rotation_y_deg: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraSnapshot {
    pub position: [f32; 3],
    pub target: [f32; 3],
    pub yaw_deg: f32,
    pub pitch_deg: f32,
    pub distance: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityBoundsSnapshot {
    pub min: [f32; 3],
    pub max: [f32; 3],
    pub center: [f32; 3],
    pub radius: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityMetrics {
    pub vertices: usize,
    pub triangles: usize,
    pub parts: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartSummary {
    pub name: String,
    pub path: String,
    pub vertices: usize,
    pub triangles: usize,
}

/// Lightweight per-model catalog row. The dashboard uses these for catalog totals
/// without walking every entity's part list; entities remain the selectable handles.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSummary {
    pub id: String,
    pub name: String,
    pub group: String,
    pub vertices: usize,
    pub triangles: usize,
    pub parts: usize,
    pub loaded: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySummary {
    pub id: String,
    pub name: String,
    pub group: String,
    pub kind: &'static str,
    pub selected: bool,
    pub controlled: bool,
    pub controllable: bool,
    /// World-space bounds center including runtime offset. Heading pivots here.
    pub position: [f32; 3],
    pub rotation_y_deg: f32,
    pub bounds: EntityBoundsSnapshot,
    pub metrics: EntityMetrics,
    pub parts: Vec<PartSummary>,
}

/// Public snapshot contract. Field names are camelCase because the primary consumer
/// is TypeScript; model JSON stays snake_case. Adding fields is backwards
/// compatible; removing/renaming requires a new schema string.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub schema: &'static str,
    pub status: &'static str,
    /// True only after the renderer adapter has completed its first frame. The
    /// wasm constructor can report Running before the event loop has ticked; JS
    /// dashboards must use this field (not status alone) before saying "ready".
    pub ready: bool,
    pub revision: u64,
    pub catalog_revision: u64,
    pub entity_count: usize,
    pub selected: Option<String>,
    pub controlled: Option<String>,
    pub view: &'static str,
    pub movement: MovementInput,
    pub camera: CameraSnapshot,
    pub entities: Vec<EntitySummary>,
    pub models: Vec<ModelSummary>,
    pub pending_requests: usize,
    pub last_error: Option<String>,
}

pub struct EngineState {
    catalog: ModelCatalog,
    runtime: HashMap<String, RuntimePose>,
    selection: Option<String>,
    controlled: Option<String>,
    view: ViewMode,
    movement: MovementInput,
    camera: CameraSnapshot,
    requests: VecDeque<ControlRequest>,
    status: EngineStatus,
    revision: u64,
    catalog_revision: u64,
    /// Set by the Bevy adapter after its first Update tick. Kept separate from
    /// status because "mount requested" and "the renderer actually ran" differ.
    frame_ready: bool,
    last_error: Option<String>,
    /// True until an explicit camera/selection action. While true, loading another
    /// model re-frames the whole scene; initial dashboard loads happen before any
    /// user interaction, so the final load frames all authored placements together.
    auto_frame: bool,
}

impl Default for EngineState {
    fn default() -> Self {
        Self::new()
    }
}

impl EngineState {
    pub fn new() -> Self {
        let mut state = Self {
            catalog: ModelCatalog::new(),
            runtime: HashMap::new(),
            selection: None,
            controlled: None,
            view: ViewMode::Orbit,
            movement: MovementInput::default(),
            camera: CameraSnapshot {
                // Placeholder orbit state; refresh_camera below computes position
                // from the same spherical formula used for every later mutation.
                position: [0.0, 8.0, 26.0],
                target: [0.0, 1.5, 0.0],
                yaw_deg: 35.0,
                pitch_deg: 22.0,
                distance: 26.0,
            },
            requests: VecDeque::new(),
            status: EngineStatus::Idle,
            revision: 0,
            catalog_revision: 0,
            frame_ready: false,
            last_error: None,
            auto_frame: true,
        };
        state.refresh_camera();
        state
    }

    // ---- read accessors used by the renderer adapter / facade ----------------

    pub fn status(&self) -> EngineStatus {
        self.status
    }

    pub fn ready(&self) -> bool {
        self.frame_ready
    }

    /// Called once per adapter tick; the transition is the first completed frame.
    /// Idempotent so the Bevy Update system can call it every frame for free.
    pub fn mark_frame_ready(&mut self) {
        if self.frame_ready {
            return;
        }
        self.frame_ready = true;
        self.touch();
    }

    pub fn catalog(&self) -> &ModelCatalog {
        &self.catalog
    }

    pub fn models(&self) -> &[GeneratedModel] {
        self.catalog.models()
    }

    pub fn catalog_revision(&self) -> u64 {
        self.catalog_revision
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn selected_id(&self) -> Option<&str> {
        self.selection.as_deref()
    }

    pub fn controlled_id(&self) -> Option<&str> {
        self.controlled.as_deref()
    }

    pub fn view(&self) -> ViewMode {
        self.view
    }

    pub fn movement(&self) -> MovementInput {
        self.movement
    }

    pub fn camera(&self) -> CameraSnapshot {
        self.camera.clone()
    }

    pub fn pose(&self, id: &str) -> Option<RuntimePose> {
        self.runtime.get(id).copied()
    }

    /// Root entity transform for the renderer. Translation keeps the authored bounds
    /// center fixed while rotating: T = center + offset - R(center), R = Ry(heading).
    pub fn render_pose(&self, id: &str) -> Option<RenderPose> {
        let model = self.catalog.get(id)?;
        let pose = self.runtime.get(id)?;
        let center = model.bounds.center();
        let rotated_center = heading_rotation_point(pose.heading_deg, center);
        Some(RenderPose {
            translation: add(
                add(center, pose.offset),
                [-rotated_center[0], -rotated_center[1], -rotated_center[2]],
            ),
            rotation_y_deg: pose.heading_deg,
        })
    }

    // ---- model loading ------------------------------------------------------

    /// Parse, generate, and append a model. Returns its id on success. A failure
    /// leaves the catalog untouched and records the message in `lastError`.
    pub fn load_model_json(&mut self, json: &str) -> Result<String, ModelError> {
        let file = match crate::schema::parse_model_json(json) {
            Ok(file) => file,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error);
            }
        };
        let model = match crate::generate::generate_model(&file) {
            Ok(model) => model,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error);
            }
        };
        let id = model.id.clone();
        if let Err(error) = self.catalog.add(model) {
            self.fail(error.to_string());
            return Err(error);
        }
        self.runtime.insert(id.clone(), RuntimePose::default());
        self.catalog_revision = self.catalog_revision.saturating_add(1);
        // During initial loading, keep re-framing the union of all authored
        // placements; after any explicit user action, leave the camera alone.
        if self.auto_frame {
            self.frame_scene();
        }
        self.last_error = None;
        self.touch();
        Ok(id)
    }

    // ---- request queue ------------------------------------------------------

    /// Queue a request without applying it. The facade enqueues then drains
    /// immediately (to surface errors synchronously); the Bevy tick drains anything
    /// a future async producer leaves behind. The queue is the single input path.
    pub fn enqueue(&mut self, request: ControlRequest) {
        self.requests.push_back(request);
    }

    pub fn pending_requests(&self) -> usize {
        self.requests.len()
    }

    /// Apply every queued request in FIFO order. Failures are collected and also
    /// stored in `lastError`; successful requests keep their own mutations.
    pub fn apply_pending(&mut self) -> Vec<EngineError> {
        let mut errors = Vec::new();
        while let Some(request) = self.requests.pop_front() {
            if let Err(error) = self.apply_one(request) {
                self.fail(error.to_string());
                errors.push(error);
            }
        }
        errors
    }

    /// Convenience for tests/embedders: enqueue + drain + return the first error.
    pub fn apply(&mut self, request: ControlRequest) -> Result<(), EngineError> {
        self.enqueue(request);
        let mut errors = self.apply_pending();
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.remove(0))
        }
    }

    /// Parse and apply one aggregate command. Model loading is deliberately NOT a
    /// command action: authored JSON is passed to load_model_json separately.
    pub fn command_json(&mut self, json: &str) -> Result<(), EngineError> {
        match ControlRequest::parse(json) {
            Ok(request) => self.apply(request),
            Err(error) => {
                // Parse failures are request failures too: record them so snapshot
                // polling can display the same message the JS call threw.
                self.fail(error.to_string());
                Err(error)
            }
        }
    }

    fn apply_one(&mut self, request: ControlRequest) -> Result<(), EngineError> {
        match request {
            ControlRequest::Select { id } => self.select(&id),
            ControlRequest::ClearSelection => self.clear_selection(),
            ControlRequest::TakeControl { id } => self.take_control(&id),
            ControlRequest::ReleaseControl => self.release_control(),
            ControlRequest::SetView { view } => self.set_view(&view),
            ControlRequest::Orbit { dx, dy } => self.orbit(dx, dy),
            ControlRequest::Zoom { amount } => self.zoom(amount),
            ControlRequest::ResetCamera => self.reset_camera(),
            ControlRequest::SetMovement {
                forward,
                strafe,
                turn,
            } => self.set_movement(MovementInput {
                forward,
                strafe,
                turn,
            }),
        }
    }

    // ---- control actions ----------------------------------------------------

    pub fn select(&mut self, id: &str) -> Result<(), EngineError> {
        // Copy the needed geometry out before mutating selection: `lookup` borrows
        // the catalog for the duration of its return value.
        let (center, radius) = {
            let model = self.lookup(id)?;
            (model.bounds.center(), model.bounds.radius())
        };
        let pose = self.runtime.get(id).copied().unwrap_or_default();
        self.selection = Some(id.to_owned());
        self.auto_frame = false;
        self.camera.target = add(center, pose.offset);
        self.camera.distance = frame_distance(radius);
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn clear_selection(&mut self) -> Result<(), EngineError> {
        self.selection = None;
        // POV/follow without any target would either cascade into an invalid camera
        // or silently show a stale entity; fall back to orbit explicitly.
        if self.controlled.is_none() && self.view != ViewMode::Orbit {
            self.view = ViewMode::Orbit;
            let (center, radius) = self.scene_center_radius();
            self.camera.target = center;
            self.camera.distance = frame_distance(radius);
        }
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn take_control(&mut self, id: &str) -> Result<(), EngineError> {
        let (center, radius, controllable) = {
            let model = self.lookup(id)?;
            (
                model.bounds.center(),
                model.bounds.radius(),
                model.controllable,
            )
        };
        if !controllable {
            return Err(EngineError::NotControllable { id: id.to_owned() });
        }
        let pose = self.runtime.get(id).copied().unwrap_or_default();
        self.selection = Some(id.to_owned());
        self.controlled = Some(id.to_owned());
        self.movement = MovementInput::default();
        self.auto_frame = false;
        // The browser contract is "take control from the default orbit view enters
        // the chase camera"; an explicit follow/POV choice is preserved so taking
        // control while already in POV does not kick the user out of the cockpit.
        if self.view == ViewMode::Orbit {
            self.view = ViewMode::Follow;
        }
        self.camera.target = add(center, pose.offset);
        self.camera.distance = frame_distance(radius);
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn release_control(&mut self) -> Result<(), EngineError> {
        self.controlled = None;
        self.movement = MovementInput::default();
        // Selection intentionally survives release: POV/follow can keep viewing the
        // selected entity. refresh_camera falls back to orbit if there is no target.
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn set_view(&mut self, view: &str) -> Result<(), EngineError> {
        let Some(mode) = ViewMode::parse(view) else {
            return Err(EngineError::InvalidView {
                view: view.to_owned(),
            });
        };
        if matches!(mode, ViewMode::Follow | ViewMode::Pov) && self.target_entity().is_none() {
            return Err(EngineError::ViewRequiresTarget {
                view: mode.as_str(),
            });
        }
        // Leaving POV clears distance during its refresh; restore a sensible orbit
        // distance before switching back.
        if mode != ViewMode::Pov && self.camera.distance < MIN_ZOOM_DISTANCE {
            self.camera.distance = self
                .target_entity()
                .and_then(|id| self.frame_for_entity(id))
                .map(|(_, radius)| frame_distance(radius))
                .unwrap_or_else(|| frame_distance(self.scene_center_radius().1));
        }
        self.view = mode;
        self.auto_frame = false;
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Orbit angles are always stored so a drag in follow/POV leaves sensible
    /// orbit angles for the next orbit switch; only orbit mode changes the current
    /// camera position. Returning Ok in every mode avoids throwing on every pointer
    /// move while the dashboard's canvas-level drag handler is active.
    pub fn orbit(&mut self, dx: f32, dy: f32) -> Result<(), EngineError> {
        if !dx.is_finite() || !dy.is_finite() {
            return Err(EngineError::InvalidInput {
                field: "orbit delta",
                reason: "must be finite numbers",
            });
        }
        self.camera.yaw_deg = wrap_degrees(self.camera.yaw_deg + dx * ORBIT_DEGREES_PER_PIXEL);
        self.camera.pitch_deg = (self.camera.pitch_deg + dy * ORBIT_DEGREES_PER_PIXEL)
            .clamp(MIN_PITCH_DEG, MAX_PITCH_DEG);
        self.auto_frame = false;
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Zoom changes orbit/follow distance. POV has no zoom (distance is zero by
    /// design) and intentionally returns Ok as a no-op rather than spamming the
    /// dashboard's wheel handler with errors.
    pub fn zoom(&mut self, amount: f32) -> Result<(), EngineError> {
        if !amount.is_finite() {
            return Err(EngineError::InvalidInput {
                field: "zoom amount",
                reason: "must be finite",
            });
        }
        if self.view == ViewMode::Pov {
            return Ok(());
        }
        // Positive zoom moves closer. Cap the exponent so even a malicious value
        // cannot produce inf/NaN before the distance clamp.
        let amount = amount.clamp(-100.0, 100.0);
        self.camera.distance = (self.camera.distance * ZOOM_FACTOR_PER_CLICK.powf(amount))
            .clamp(MIN_ZOOM_DISTANCE, MAX_ZOOM_DISTANCE);
        self.auto_frame = false;
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn set_movement(&mut self, movement: MovementInput) -> Result<(), EngineError> {
        if !movement.forward.is_finite()
            || !movement.strafe.is_finite()
            || !movement.turn.is_finite()
        {
            return Err(EngineError::InvalidInput {
                field: "movement",
                reason: "forward, strafe, and turn must be finite",
            });
        }
        self.movement = movement.sanitized();
        self.clear_error();
        self.touch();
        Ok(())
    }

    pub fn reset_camera(&mut self) -> Result<(), EngineError> {
        let (center, radius) = self
            .target_entity()
            .and_then(|id| self.frame_for_entity(id))
            .unwrap_or_else(|| self.scene_center_radius());
        self.camera.target = center;
        self.camera.distance = frame_distance(radius);
        self.camera.yaw_deg = 35.0;
        self.camera.pitch_deg = 22.0;
        self.auto_frame = false;
        self.refresh_camera();
        self.clear_error();
        self.touch();
        Ok(())
    }

    // ---- per-frame tick (called by cinematic-bevy) --------------------------

    /// Advance possession movement by `dt` seconds and refresh the camera.
    ///
    /// `host_movement` is the keyboard state for this frame (Bevy supplies it); it
    /// is summed with the persistent wrapper analog axes. dt is clamped to 250 ms
    /// so a backgrounded tab cannot teleport the entity. Returns without touching
    /// state when there is no controlled entity or no movement, which keeps snapshot
    /// revision quiet while idle.
    pub fn advance(&mut self, dt_seconds: f32, host_movement: MovementInput) {
        let dt = clamp_finite(dt_seconds, 0.0, 0.25, 0.0);
        if dt == 0.0 {
            return;
        }
        let Some(id) = self.controlled.clone() else {
            return;
        };
        let Some(model) = self.catalog.get(&id) else {
            return;
        };
        let input = MovementInput::combined(self.movement, host_movement);
        if input.is_zero() {
            return;
        }
        let pose = self.runtime.entry(id.clone()).or_default();
        let heading_rad = pose.heading_deg.to_radians();
        let (sin, cos) = heading_rad.sin_cos();
        // forward = (sin h, 0, cos h); right = cross(forward, up) = (-cos h, 0, sin h).
        // At heading 0 (facing +Z) this places screen-right at -X for a camera behind,
        // which is the standard right-handed basis, not an arbitrary sign choice.
        let forward = [sin, 0.0, cos];
        let right = [-cos, 0.0, sin];
        pose.offset[0] += (forward[0] * input.forward * FORWARD_SPEED
            + right[0] * input.strafe * STRAFE_SPEED)
            * dt;
        pose.offset[1] += (forward[1] * input.forward * FORWARD_SPEED
            + right[1] * input.strafe * STRAFE_SPEED)
            * dt;
        pose.offset[2] += (forward[2] * input.forward * FORWARD_SPEED
            + right[2] * input.strafe * STRAFE_SPEED)
            * dt;
        pose.heading_deg =
            wrap_degrees(pose.heading_deg + input.turn * TURN_DEGREES_PER_SECOND * dt);
        let pose = *pose;

        // While controlling in orbit mode, keep the orbit target on the entity at
        // the user's fixed angle/distance. Follow/POV recompute from pose anyway.
        if self.view == ViewMode::Orbit {
            self.camera.target = add(model.bounds.center(), pose.offset);
        }
        self.refresh_camera();
        self.touch();
    }

    pub fn set_status(&mut self, status: EngineStatus) {
        if self.status != status {
            self.status = status;
            self.touch();
        }
    }

    // ---- snapshots ----------------------------------------------------------

    pub fn snapshot(&self) -> EngineSnapshot {
        EngineSnapshot {
            schema: SNAPSHOT_SCHEMA,
            status: self.status.as_str(),
            ready: self.frame_ready,
            revision: self.revision,
            catalog_revision: self.catalog_revision,
            entity_count: self.catalog.len(),
            selected: self.selection.clone(),
            controlled: self.controlled.clone(),
            view: self.view.as_str(),
            movement: self.movement,
            camera: self.camera.clone(),
            entities: self
                .catalog
                .models()
                .iter()
                .map(|model| self.entity_summary_for_model(model))
                .collect(),
            models: self.catalog.models().iter().map(model_summary).collect(),
            pending_requests: self.requests.len(),
            last_error: self.last_error.clone(),
        }
    }

    pub fn snapshot_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(&self.snapshot())
    }

    pub fn entity_summary(&self, id: &str) -> Option<EntitySummary> {
        self.catalog
            .get(id)
            .map(|model| self.entity_summary_for_model(model))
    }

    fn entity_summary_for_model(&self, model: &GeneratedModel) -> EntitySummary {
        let pose = self.runtime.get(&model.id).copied().unwrap_or_default();
        EntitySummary {
            id: model.id.clone(),
            name: model.name.clone(),
            group: model.group.clone(),
            kind: "model",
            selected: self.selection.as_deref() == Some(model.id.as_str()),
            controlled: self.controlled.as_deref() == Some(model.id.as_str()),
            controllable: model.controllable,
            position: add(model.bounds.center(), pose.offset),
            rotation_y_deg: pose.heading_deg,
            bounds: EntityBoundsSnapshot {
                min: model.bounds.min,
                max: model.bounds.max,
                center: model.bounds.center(),
                radius: model.bounds.radius(),
            },
            metrics: EntityMetrics {
                vertices: model.vertex_count,
                triangles: model.triangle_count,
                parts: model.part_count(),
            },
            parts: model
                .parts
                .iter()
                .map(|part| PartSummary {
                    name: part.name.clone(),
                    path: part.path.clone(),
                    vertices: part.mesh.vertex_count(),
                    triangles: part.mesh.triangle_count(),
                })
                .collect(),
        }
    }

    // ---- camera math --------------------------------------------------------

    fn lookup(&self, id: &str) -> Result<&GeneratedModel, EngineError> {
        self.catalog
            .get(id)
            .ok_or_else(|| EngineError::UnknownEntity { id: id.to_owned() })
    }

    fn target_entity(&self) -> Option<&str> {
        self.controlled.as_deref().or(self.selection.as_deref())
    }

    fn frame_for_entity(&self, id: &str) -> Option<([f32; 3], f32)> {
        let model = self.catalog.get(id)?;
        let pose = self.runtime.get(id).copied().unwrap_or_default();
        Some((
            add(model.bounds.center(), pose.offset),
            model.bounds.radius(),
        ))
    }

    fn scene_center_radius(&self) -> ([f32; 3], f32) {
        let mut union = None;
        for model in self.catalog.models() {
            let pose = self.runtime.get(&model.id).copied().unwrap_or_default();
            let translated = model.bounds.translated(pose.offset);
            union = Some(match union {
                Some(existing) => crate::mesh::Bounds::union(existing, translated),
                None => translated,
            });
        }
        match union {
            Some(bounds) => (bounds.center(), bounds.radius()),
            None => ([0.0, 1.5, 0.0], 10.0),
        }
    }

    fn frame_scene(&mut self) {
        let (center, radius) = self.scene_center_radius();
        self.camera.target = center;
        self.camera.distance = frame_distance(radius);
        self.camera.yaw_deg = 35.0;
        self.camera.pitch_deg = 22.0;
        self.refresh_camera();
    }

    /// Recompute `camera.position` and, for follow/POV, `camera.target` from the
    /// current mode + entity poses. Orbit uses the stored target/distance/angles.
    fn refresh_camera(&mut self) {
        let target_entity = self.controlled.clone().or_else(|| self.selection.clone());
        // A follow/POV view with no entity is invalid; fall back to orbit rather
        // than leaving a camera frozen inside the scene. POV leaves distance at 0
        // and its target points far along the old heading, so ALSO restore the
        // scene-framed orbit target/distance here: without this, releasing control
        // after clear_selection (POV) would clamp distance to MIN_ZOOM_DISTANCE and
        // keep orbiting a far-away stale target (the "zoom zero trap").
        if matches!(self.view, ViewMode::Follow | ViewMode::Pov) && target_entity.is_none() {
            self.view = ViewMode::Orbit;
            let (center, radius) = self.scene_center_radius();
            self.camera.target = center;
            self.camera.distance = frame_distance(radius);
        }

        match self.view {
            ViewMode::Orbit => {
                let distance = self
                    .camera
                    .distance
                    .clamp(MIN_ZOOM_DISTANCE, MAX_ZOOM_DISTANCE);
                self.camera.distance = distance;
                let yaw = self.camera.yaw_deg.to_radians();
                let pitch = self
                    .camera
                    .pitch_deg
                    .clamp(MIN_PITCH_DEG, MAX_PITCH_DEG)
                    .to_radians();
                let cos_pitch = pitch.cos();
                self.camera.position = [
                    self.camera.target[0] + distance * cos_pitch * yaw.sin(),
                    self.camera.target[1] + distance * pitch.sin(),
                    self.camera.target[2] + distance * cos_pitch * yaw.cos(),
                ];
            }
            ViewMode::Follow => {
                if let Some(frame) = target_entity
                    .as_deref()
                    .and_then(|id| self.frame_for_entity(id))
                {
                    let model = self
                        .catalog
                        .get(target_entity.as_deref().unwrap_or_default());
                    let heading = model
                        .and_then(|model| self.runtime.get(&model.id))
                        .map(|pose| pose.heading_deg)
                        .unwrap_or(0.0);
                    let distance = self
                        .camera
                        .distance
                        .clamp(MIN_ZOOM_DISTANCE, MAX_ZOOM_DISTANCE);
                    let (center, _) = frame;
                    let (sin, cos) = heading.to_radians().sin_cos();
                    // Behind = -forward = (-sin, 0, -cos); lift proportional to
                    // distance so large props still get a usable chase angle.
                    self.camera.target = center;
                    self.camera.position = [
                        center[0] - sin * distance,
                        center[1] + (distance * 0.3).clamp(1.0, 20.0),
                        center[2] - cos * distance,
                    ];
                }
            }
            ViewMode::Pov => {
                if let Some(frame) = target_entity
                    .as_deref()
                    .and_then(|id| self.frame_for_entity(id))
                {
                    let model = self
                        .catalog
                        .get(target_entity.as_deref().unwrap_or_default());
                    let heading = model
                        .and_then(|model| self.runtime.get(&model.id))
                        .map(|pose| pose.heading_deg)
                        .unwrap_or(0.0);
                    let (center, _) = frame;
                    let eye_height = model
                        .map(|model| (model.bounds.size()[1] * 0.18).clamp(0.35, 2.5))
                        .unwrap_or(0.6);
                    let (sin, cos) = heading.to_radians().sin_cos();
                    let forward = [sin, 0.0, cos];
                    self.camera.position = [
                        center[0] + forward[0] * 0.2,
                        center[1] + eye_height,
                        center[2] + forward[2] * 0.2,
                    ];
                    // Look far ahead along the heading; a fixed 10-unit lead keeps
                    // the look direction stable and avoids a zero-length view vector.
                    self.camera.target = [
                        self.camera.position[0] + forward[0] * 10.0,
                        self.camera.position[1],
                        self.camera.position[2] + forward[2] * 10.0,
                    ];
                    self.camera.distance = 0.0;
                }
            }
        }
    }

    fn fail(&mut self, message: String) {
        self.last_error = Some(message);
        self.touch();
    }

    fn clear_error(&mut self) {
        self.last_error = None;
    }

    fn touch(&mut self) {
        self.revision = self.revision.saturating_add(1);
    }
}

fn model_summary(model: &GeneratedModel) -> ModelSummary {
    ModelSummary {
        id: model.id.clone(),
        name: model.name.clone(),
        group: model.group.clone(),
        vertices: model.vertex_count,
        triangles: model.triangle_count,
        parts: model.part_count(),
        // Models only enter the catalog after full parse/generate validation; a
        // failed load is reported via lastError and never creates a row here.
        loaded: true,
    }
}

fn frame_distance(radius: f32) -> f32 {
    // A sphere of radius r fits a 45° vertical FOV at r / sin(22.5°) ≈ 2.61r.
    // Use 3r + 2 so wide/placed compositions still breathe.
    let radius = if radius.is_finite() {
        radius.max(0.0)
    } else {
        0.0
    };
    (radius * 3.0 + 2.0).clamp(2.0, MAX_ZOOM_DISTANCE)
}
