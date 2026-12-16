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
//
// EXTERNAL ASSETS (cinematic.asset/v1, see asset.rs): an imported GLB record lives
// in the same catalog with declared (root-transformed) bounds and no generated
// parts, so selection/possession/cutscene math below is shared. Its readiness lives
// in the separate `assets` map (pending/ready/failed) and is updated by
// mark_asset_ready/mark_asset_failed; those transitions deliberately do NOT bump
// catalog_revision because no geometry changed.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::assembly::{
    AnimationCommand, AssemblyAnimationState, AssemblyDescriptor, AssemblyFile, AssemblyLibrary,
    MAX_ASSEMBLY_SPEED, MAX_ASSEMBLY_TIME, generate_assembly_model, parse_assembly_json,
    parse_library_asset_json,
};
use crate::asset::{
    AssetAnimation, AssetDescriptor, AssetStatus, generate_asset_model, parse_asset_json,
    sanitize_asset_error,
};
use crate::catalog::ModelCatalog;
use crate::cutscene::{CutsceneMetadata, CutsceneStatus, sample_camera, sample_track};
use crate::error::{EngineError, ModelError};
use crate::generate::heading_rotation_point;
use crate::math::{add, clamp_finite, wrap_degrees};
use crate::mesh::GeneratedModel;
use crate::schema::{Cutscene, SNAPSHOT_SCHEMA, sanitize_axis};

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
    /// Start the registered cutscene with this cutscene id (not the source model
    /// id). Rejected while an entity is controlled; camera is saved first.
    PlayCutscene {
        id: String,
    },
    PauseCutscene,
    ResumeCutscene,
    /// Clamp seconds into [0, duration]; non-finite values are rejected.
    SeekCutscene {
        time: f64,
    },
    StopCutscene,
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

/// Camera + view captured before the first cutscene starts. A normal stop (no
/// controlled entity) restores both; `refresh_camera` then revalidates follow/POV
/// targets so a model unloaded during the cutscene can never leave a broken camera.
/// While an entity is controlled the reservation is discarded instead, because the
/// possession camera wins (see `stop_cutscene_internal`).
#[derive(Debug, Clone)]
struct SavedCamera {
    camera: CameraSnapshot,
    view: ViewMode,
}

/// Active cutscene bookkeeping. The definition itself stays owned by the source
/// model (catalog), so unloading the model naturally unregisters it; the engine
/// only stores ids/clock/lifecycle + the pre-cutscene camera reservation.
#[derive(Debug, Clone)]
struct ActiveCutscene {
    id: String,
    source_model_id: String,
    status: CutsceneStatus,
    time: f64,
    saved: SavedCamera,
}

/// Mutable readiness of one registered external asset. Kept beside the catalog
/// (not inside `GeneratedModel`) so `mark_asset_ready`/`mark_asset_failed` can
/// change status without invalidating the renderer's cloned model list or touching
/// `catalog_revision`. `error` is Some only in the Failed state.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AssetRuntimeState {
    status: AssetStatus,
    error: Option<String>,
}

impl AssetRuntimeState {
    /// Registration always starts pending: the adapter owns all I/O.
    fn pending() -> Self {
        Self {
            status: AssetStatus::Pending,
            error: None,
        }
    }
}

/// Measured source facts reported by a renderer adapter after it loaded a GLB.
/// Core has no parser, so these values are never derived or invented here: a
/// missing entry means "not measured yet", and assembly instance totals are only
/// produced when every leaf's source has been measured (no partial fabrication).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMetrics {
    pub vertices: usize,
    pub triangles: usize,
    pub images: usize,
    pub texture_bytes: usize,
}

impl SourceMetrics {
    /// Per-instance aggregation: every leaf counts, including duplicate source
    /// references, because each leaf is a real rendered instance.
    fn saturating_add(self, other: Self) -> Self {
        Self {
            vertices: self.vertices.saturating_add(other.vertices),
            triangles: self.triangles.saturating_add(other.triangles),
            images: self.images.saturating_add(other.images),
            texture_bytes: self.texture_bytes.saturating_add(other.texture_bytes),
        }
    }
}

/// Mutable per-leaf readiness inside one assembly instance. Status changes never
/// bump `catalog_revision`: the renderer keeps its scene and only the leaf row
/// changes.
#[derive(Debug, Clone, PartialEq)]
struct ComponentRuntimeStatus {
    status: AssetStatus,
    error: Option<String>,
    /// Non-terminal adapter warning (e.g. a command-time clip the source cannot
    /// play). Readiness can still be `ready`; the warning is visible in snapshots
    /// so a command is never silently claimed as applied.
    warning: Option<String>,
}

impl ComponentRuntimeStatus {
    fn pending() -> Self {
        Self {
            status: AssetStatus::Pending,
            error: None,
            warning: None,
        }
    }
}

/// Desired playback + the generation of the last seek command. The generation
/// forces the adapter to re-seek even when the numeric time value is repeated.
#[derive(Debug, Clone, Copy, PartialEq)]
struct AnimationDesiredState {
    state: AssemblyAnimationState,
    generation: u64,
}

/// Partial desired-state patch from `set_animation`. Omitted fields keep their
/// current value; `time` (when present) increments the seek generation so a
/// repeated same-second seek still reaches the adapter.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct AnimationPatch {
    clip: Option<u32>,
    play: Option<bool>,
    repeat: Option<bool>,
    speed: Option<f32>,
    time: Option<f64>,
}

impl AnimationDesiredState {
    fn apply(&mut self, patch: AnimationPatch) {
        if let Some(clip) = patch.clip {
            self.state.clip = Some(clip);
        }
        if let Some(play) = patch.play {
            self.state.play = play;
        }
        if let Some(repeat) = patch.repeat {
            self.state.repeat = repeat;
        }
        if let Some(speed) = patch.speed {
            self.state.speed = speed;
        }
        if let Some(time) = patch.time {
            self.state.time = Some(time);
            // A seek is an event, not just state: bump so the adapter re-seeks.
            self.generation = self.generation.saturating_add(1);
        }
    }
}

/// Aggregate per-leaf readiness into the whole-instance status.
fn aggregate_status(statuses: impl Iterator<Item = AssetStatus>) -> AssetStatus {
    let mut any_pending = false;
    for status in statuses {
        match status {
            AssetStatus::Failed => return AssetStatus::Failed,
            AssetStatus::Pending => any_pending = true,
            AssetStatus::Ready => {}
        }
    }
    if any_pending {
        AssetStatus::Pending
    } else {
        AssetStatus::Ready
    }
}

/// All mutable runtime state for one loaded assembly instance. Kept out of the
/// immutable descriptor so status/animation changes never rebuild the catalog.
#[derive(Debug, Clone, PartialEq)]
struct AssemblyInstanceRuntime {
    statuses: std::collections::BTreeMap<String, ComponentRuntimeStatus>,
    /// Shared group desired states (only groups referenced by a leaf).
    groups: std::collections::BTreeMap<String, AnimationDesiredState>,
    /// Desired states for leaves not in a group.
    leaves: std::collections::BTreeMap<String, AnimationDesiredState>,
}

impl AssemblyInstanceRuntime {
    fn new(descriptor: &AssemblyDescriptor) -> Self {
        let mut statuses = std::collections::BTreeMap::new();
        let mut groups = std::collections::BTreeMap::new();
        let mut leaves = std::collections::BTreeMap::new();
        for (name, state) in &descriptor.groups {
            groups.insert(
                name.clone(),
                AnimationDesiredState {
                    state: *state,
                    generation: 0,
                },
            );
        }
        for leaf in &descriptor.leaves {
            statuses.insert(leaf.key.clone(), ComponentRuntimeStatus::pending());
            if leaf.animation_group.is_none() {
                // Seed the desired state from the component override or the asset
                // manifest default; the resource format's neutral default applies
                // to static leaves.
                let state = leaf
                    .animation
                    .or_else(|| {
                        leaf.default_animation
                            .as_ref()
                            .map(AssemblyAnimationState::from_asset_animation)
                    })
                    .unwrap_or_default();
                leaves.insert(
                    leaf.key.clone(),
                    AnimationDesiredState {
                        state,
                        generation: 0,
                    },
                );
            }
        }
        Self {
            statuses,
            groups,
            leaves,
        }
    }

    fn effective(
        &self,
        descriptor: &AssemblyDescriptor,
        key: &str,
    ) -> Option<&AnimationDesiredState> {
        let leaf = descriptor.leaves.iter().find(|leaf| leaf.key == key)?;
        match &leaf.animation_group {
            Some(group) => self.groups.get(group),
            None => self.leaves.get(key),
        }
    }
}

/// One leaf's effective desired playback, as the renderer adapter consumes it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyAnimationPlayback {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<u32>,
    pub play: bool,
    pub repeat: bool,
    pub speed: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time: Option<f64>,
    /// Seek generation; increments on every explicit time command.
    pub generation: u64,
}

impl AssemblyAnimationPlayback {
    fn from_state(desired: &AnimationDesiredState) -> Self {
        Self {
            clip: desired.state.clip,
            play: desired.state.play,
            repeat: desired.state.repeat,
            speed: desired.state.speed,
            time: desired.state.time,
            generation: desired.generation,
        }
    }
}

/// Effective playback for every leaf of one instance, keyed by leaf path. Cloned
/// to the adapter so the engine lock is not held while Bevy writes players.
pub type AssemblyPlayback = std::collections::BTreeMap<String, AssemblyAnimationPlayback>;

/// Status/error of one assembly leaf, returned by the accessor pair below.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssemblyComponentStatus {
    pub status: AssetStatus,
    pub error: Option<String>,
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
    /// Present only for external (`cinematic.asset/v1`) records; procedural rows
    /// omit the field entirely so their snapshot JSON is byte-identical to earlier
    /// releases.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<AssetSummary>,
    /// Present only for `cinematic.assembly/v1` records.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assembly: Option<AssemblySummary>,
}

/// External-asset source + readiness row exposed to TypeScript. Deliberately
/// compact: URI/scene/animation identify the source, status/error report adapter
/// progress. Root placement/local bounds/eye/provenance stay in the Rust-side
/// `AssetDescriptor` (`GeneratedModel::asset`) because only the renderer needs them.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSummary {
    pub uri: String,
    pub scene: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<AssetAnimation>,
    /// `pending|ready|failed` (`AssetStatus::as_str`).
    pub status: &'static str,
    /// Sanitized adapter failure message; only present while Failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Adapter-measured source counts (vertices/triangles/images/texture bytes).
    /// Absent until the renderer reports them; core never derives or invents them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub measured: Option<SourceMetrics>,
}

/// One resolved leaf row inside an assembly summary. Keyed by the stable leaf path
/// (`body`, `left-hand/torch`, ...); status is per leaf and animation is the
/// effective desired playback (shared group state when the leaf belongs to one).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyComponentSummary {
    pub key: String,
    pub asset_id: String,
    pub uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// `pending|ready|failed`; failed is terminal until unload/reload.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Non-terminal adapter warning; readiness can still be ready. Cleared when a
    /// later command becomes applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub animation: AssemblyAnimationSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub measured: Option<SourceMetrics>,
}

/// Desired playback exposed to TypeScript. `time` is the last commanded seek
/// target, not a live player clock. `generation` bumps on explicit seeks so a
/// repeated same-second seek is still observable.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyAnimationSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<u32>,
    pub play: bool,
    pub repeat: bool,
    pub speed: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time: Option<f64>,
    pub generation: u64,
}

impl AssemblyAnimationSummary {
    fn from_playback(playback: &AssemblyAnimationPlayback) -> Self {
        Self {
            clip: playback.clip,
            play: playback.play,
            repeat: playback.repeat,
            speed: playback.speed,
            time: playback.time,
            generation: playback.generation,
        }
    }
}

/// Whole-instance assembly row: definition id, per-registration generation, the
/// aggregate pending/ready/failed status, the resolved leaf table and (only when
/// every leaf's source has been measured) aggregated instance metrics.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblySummary {
    pub definition_id: String,
    pub generation: u64,
    pub status: &'static str,
    pub component_count: usize,
    pub components: Vec<AssemblyComponentSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub measured: Option<SourceMetrics>,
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
    /// Present only for external (`cinematic.asset/v1`) records; see ModelSummary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<AssetSummary>,
    /// Present only for `cinematic.assembly/v1` records.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assembly: Option<AssemblySummary>,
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
    /// Compact cutscene lifecycle; no key arrays or geometry.
    pub cutscene: CutsceneMetadata,
    pub entities: Vec<EntitySummary>,
    pub models: Vec<ModelSummary>,
    pub pending_requests: usize,
    pub last_error: Option<String>,
}

pub struct EngineState {
    catalog: ModelCatalog,
    runtime: HashMap<String, RuntimePose>,
    /// Readiness for external (cinematic.asset/v1) records only, keyed by model id.
    /// Procedural ids never appear here; `asset_status` returns None for them.
    assets: HashMap<String, AssetRuntimeState>,
    /// Registered library definitions (`cinematic.assembly/v1`). No catalog row and
    /// no I/O; they persist across instance unload/reload.
    library: AssemblyLibrary,
    /// Mutable per-instance assembly readiness/animation state, keyed by instance
    /// model id. Removed on unload; library definitions stay.
    assemblies: HashMap<String, AssemblyInstanceRuntime>,
    /// Monotonic per-registration generation stamped on every AssemblyDescriptor.
    assembly_generation: u64,
    /// Same counter for single-asset registrations (asset reload detection).
    asset_generation: u64,
    /// Per-registration counter for every catalog record (procedural assets too),
    /// stored on `GeneratedModel::registration` so a same-id unload+reload in one
    /// tick is always respawned by the renderer.
    model_registration: u64,
    /// Adapter-measured counts keyed by source URI. Never derived by core.
    source_metrics: HashMap<String, SourceMetrics>,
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
    /// At most one timeline is active per engine. `Some` covers Playing/Paused/
    /// Completed; Idle is `None`.
    active_cutscene: Option<ActiveCutscene>,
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
            assets: HashMap::new(),
            library: AssemblyLibrary::new(),
            assemblies: HashMap::new(),
            assembly_generation: 0,
            asset_generation: 0,
            model_registration: 0,
            source_metrics: HashMap::new(),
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
            active_cutscene: None,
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

    pub fn cutscene_status(&self) -> CutsceneStatus {
        self.active_cutscene
            .as_ref()
            .map(|active| active.status)
            .unwrap_or(CutsceneStatus::Idle)
    }

    pub fn cutscene_id(&self) -> Option<&str> {
        self.active_cutscene
            .as_ref()
            .map(|active| active.id.as_str())
    }

    /// Compact snapshot metadata. Unresolved targets are recomputed from the live
    /// catalog on every snapshot, so load/unload during playback updates the
    /// warning list without throwing or autoloading.
    pub fn cutscene_metadata(&self) -> CutsceneMetadata {
        let Some(active) = &self.active_cutscene else {
            return CutsceneMetadata::idle();
        };
        let definition = self.cutscene_definition(&active.id);
        let duration = definition.map(|cutscene| cutscene.duration).unwrap_or(0.0);
        let unresolved_targets = definition
            .map(|cutscene| {
                cutscene
                    .tracks
                    .iter()
                    .filter(|track| !self.catalog.contains(&track.target))
                    .map(|track| track.target.clone())
                    .collect()
            })
            .unwrap_or_default();
        CutsceneMetadata {
            id: Some(active.id.clone()),
            status: active.status.as_str(),
            time: active.time,
            duration,
            camera_active: active.status == CutsceneStatus::Playing,
            unresolved_targets,
        }
    }

    /// Root entity transform for the renderer. Translation keeps the authored bounds
    /// center fixed while rotating: T = center + offset - R(center), R = Ry(heading).
    /// An active cutscene may supply a presentation override for this root; the
    /// underlying RuntimePose is never mutated and a controlled root always wins.
    pub fn render_pose(&self, id: &str) -> Option<RenderPose> {
        let model = self.catalog.get(id)?;
        let base = self.runtime.get(id).copied().unwrap_or_default();
        let pose = self.presentation_pose(model, base);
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

    /// Presentation pose used for both rendering and entity summaries. Returns the
    /// runtime pose unless an active timeline owns a track for this root. Controlled
    /// roots are skipped entirely, which is what makes user movement win.
    fn presentation_pose(&self, model: &GeneratedModel, base: RuntimePose) -> RuntimePose {
        let Some(active) = &self.active_cutscene else {
            return base;
        };
        if !matches!(
            active.status,
            CutsceneStatus::Playing | CutsceneStatus::Paused | CutsceneStatus::Completed
        ) {
            return base;
        }
        if self.controlled.as_deref() == Some(model.id.as_str()) {
            return base;
        }
        let Some(definition) = self.cutscene_definition(&active.id) else {
            return base;
        };
        let time = active.time.clamp(0.0, definition.duration);
        match sample_track(definition, &model.id, time) {
            // Track keys carry absolute presentation offset/heading; the runtime
            // offset/heading remain untouched underneath.
            Some((offset, heading_deg)) => RuntimePose {
                offset,
                heading_deg,
            },
            None => base,
        }
    }

    fn effective_pose(&self, id: &str) -> Option<RuntimePose> {
        let model = self.catalog.get(id)?;
        let base = self.runtime.get(id).copied().unwrap_or_default();
        Some(self.presentation_pose(model, base))
    }

    fn cutscene_definition(&self, cutscene_id: &str) -> Option<&Cutscene> {
        self.catalog
            .cutscene(cutscene_id)
            .map(|(_, cutscene)| cutscene)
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
        let mut model = match crate::generate::generate_model(&file) {
            Ok(model) => model,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error);
            }
        };
        self.model_registration = self.model_registration.saturating_add(1);
        model.registration = self.model_registration;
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

    /// Parse + validate a `cinematic.asset/v1` manifest, append its external model
    /// record to the catalog, and mark it `pending`. Returns the stable id.
    ///
    /// Registration is synchronous and does NO I/O: core stores the descriptor
    /// (URI, scene, animation, declared local bounds, root placement) and the
    /// renderer adapter owns fetching/parsing the GLB. The record participates in
    /// the exact same catalog/selection/control/cutscene machinery as a procedural
    /// model, using the declared bounds placed by the root transform.
    ///
    /// Contract:
    ///   * validation failure -> `EngineError::Asset`; the catalog, runtime poses,
    ///     asset status map, and `catalog_revision` are untouched (only `lastError`
    ///     and `revision` move, matching `load_model_json`; `lastError` stores the
    ///     inner validation text exactly like a procedural `ModelError` load);
    ///   * duplicate id (across procedural and external sources, in either order)
    ///     -> `EngineError::Model(ModelError::DuplicateModelId)`; nothing mutates;
    ///   * success -> `catalog_revision` and `revision` each advance once, the new
    ///     entity is `pending` and appears in snapshots with `asset.status` set.
    ///
    /// Readiness changes must go through `mark_asset_ready`/`mark_asset_failed`;
    /// they do not bump `catalog_revision`.
    pub fn load_asset_json(&mut self, json: &str) -> Result<String, EngineError> {
        let file = match parse_asset_json(json) {
            Ok(file) => file,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error.into());
            }
        };
        let mut model = match generate_asset_model(&file) {
            Ok(model) => model,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error.into());
            }
        };
        // Stamp the per-registration generation so an unload+reload in one JS tick
        // is observable to the adapter even though the catalog gate only sees the
        // final state.
        self.asset_generation = self.asset_generation.saturating_add(1);
        if let Some(descriptor) = &mut model.asset {
            descriptor.generation = self.asset_generation;
        }
        self.model_registration = self.model_registration.saturating_add(1);
        model.registration = self.model_registration;
        let id = model.id.clone();
        if let Err(error) = self.catalog.add(model) {
            self.fail(error.to_string());
            return Err(error.into());
        }
        self.runtime.insert(id.clone(), RuntimePose::default());
        self.assets.insert(id.clone(), AssetRuntimeState::pending());
        // A new catalog row/entity is a geometry-level change (the adapter must at
        // least create a placeholder root), so registration bumps the catalog
        // revision exactly like a procedural load. Status transitions never do.
        self.catalog_revision = self.catalog_revision.saturating_add(1);
        if self.auto_frame {
            self.frame_scene();
        }
        self.last_error = None;
        self.touch();
        Ok(id)
    }

    // ---- external-asset readiness -------------------------------------------

    /// Resolved external descriptor for `id`, if the record came from
    /// `cinematic.asset/v1`. Procedural models return None.
    pub fn asset_descriptor(&self, id: &str) -> Option<&AssetDescriptor> {
        self.catalog.get(id)?.asset.as_ref()
    }

    /// Current readiness of an external asset, or None for unknown ids and
    /// procedural models. Adapters poll this to decide what still needs loading;
    /// `pending_asset_ids` returns the same information in catalog order.
    pub fn asset_status(&self, id: &str) -> Option<AssetStatus> {
        self.assets.get(id).map(|state| state.status)
    }

    /// Sanitized failure message for a `failed` external asset. None while
    /// pending/ready, for procedural models, and for unknown ids.
    pub fn asset_error(&self, id: &str) -> Option<&str> {
        self.assets.get(id).and_then(|state| state.error.as_deref())
    }

    // ---- assembly libraries / instances -------------------------------------

    /// Register one `cinematic.asset/v1` document as a library definition by its
    /// stable `id`. No catalog row, no I/O, no revision change: the renderer only
    /// learns about the source when an assembly leaf (or legacy asset row) needs
    /// it. Registering the identical document again is an idempotent Ok; a
    /// conflicting redefinition throws, so repeated dashboard registration passes
    /// can never silently swap geometry under a live instance.
    pub fn register_asset_library_json(&mut self, json: &str) -> Result<String, EngineError> {
        let file = parse_library_asset_json(json)?;
        let id = file.id.clone();
        self.library.register_asset(file)?;
        Ok(id)
    }

    /// Register one `cinematic.assembly/v1` document as a library definition.
    /// Structural validation only: component references may point at definitions
    /// registered later, so references/cycles are resolved at load.
    pub fn register_assembly_library_json(&mut self, json: &str) -> Result<String, EngineError> {
        let file = parse_assembly_json(json)?;
        let id = file.id.clone();
        self.library.register_assembly(file)?;
        Ok(id)
    }

    /// Registered libraries (asset URI refs, assembly definitions). Read-only.
    pub fn library(&self) -> &AssemblyLibrary {
        &self.library
    }

    /// Load one assembly instance into the catalog.
    ///
    /// `json_or_id` accepts either an authored `cinematic.assembly/v1` document
    /// (trimmed value starts with `{`: parsed + registered then loaded) or a
    /// library definition id. Returns the stable instance id (the definition id).
    ///
    /// Contract mirrors `load_asset_json`: validation/resolution failures leave
    /// the catalog, library, runtime state and `catalog_revision` untouched (only
    /// `lastError`/`revision` move); a success bumps `catalog_revision` exactly
    /// once and starts every leaf `pending`. Library definitions persist after
    /// unload; resolving the same id again creates a fresh generation.
    pub fn load_assembly_json(&mut self, json_or_id: &str) -> Result<String, EngineError> {
        let trimmed = json_or_id.trim();
        if trimmed.is_empty() {
            return Err(EngineError::Assembly(crate::error::AssemblyError::Json {
                message: "assembly document/id must not be empty".to_owned(),
            }));
        }
        let raw_file = if trimmed.starts_with('{') {
            Some(parse_assembly_json(trimmed)?)
        } else {
            None
        };
        let file: AssemblyFile = match &raw_file {
            Some(file) => file.clone(),
            None => self.library.assembly(trimmed).cloned().ok_or_else(|| {
                EngineError::UnknownAssembly {
                    id: trimmed.to_owned(),
                }
            })?,
        };
        // Atomic raw-document load: resolve against a CANDIDATE library that
        // includes the new definition, then commit only after the catalog add
        // succeeds. A failed resolution/duplicate instance must not leave a
        // half-registered definition that blocks a corrected same-id retry. The
        // candidate also lets cycles through this definition be detected.
        let candidate_library;
        let library = match &raw_file {
            Some(_) => {
                candidate_library = {
                    let mut candidate = self.library.clone();
                    candidate.register_assembly(file.clone())?;
                    candidate
                };
                &candidate_library
            }
            None => &self.library,
        };
        // One resolve + generate pass: the generated model already carries the
        // derived bounds and resolved descriptor. Re-resolving would double the
        // 512-leaf worst case for no benefit.
        let mut model = match generate_assembly_model(library, &file) {
            Ok(model) => model,
            Err(error) => {
                self.fail(error.to_string());
                return Err(error.into());
            }
        };
        // Stamp the per-registration generation: a reload of the same definition id
        // (unload + load without an intervening adapter sync) must be detected.
        self.assembly_generation = self.assembly_generation.saturating_add(1);
        if let Some(descriptor) = &mut model.assembly {
            descriptor.generation = self.assembly_generation;
        }
        self.model_registration = self.model_registration.saturating_add(1);
        model.registration = self.model_registration;
        let descriptor = model
            .assembly
            .as_ref()
            .cloned()
            .expect("generate_assembly_model always sets the descriptor");
        let id = model.id.clone();
        if let Err(error) = self.catalog.add(model) {
            self.fail(error.to_string());
            return Err(error.into());
        }
        // Commit a raw definition only after instance registration succeeded.
        if raw_file.is_some() {
            self.library.register_assembly(file)?;
        }
        self.runtime.insert(id.clone(), RuntimePose::default());
        self.assemblies
            .insert(id.clone(), AssemblyInstanceRuntime::new(&descriptor));
        self.catalog_revision = self.catalog_revision.saturating_add(1);
        if self.auto_frame {
            self.frame_scene();
        }
        self.last_error = None;
        self.touch();
        Ok(id)
    }

    /// Whole-instance status: failed if any leaf failed, ready only when every
    /// leaf is ready, otherwise pending. None for unknown/procedural ids.
    pub fn assembly_status(&self, id: &str) -> Option<AssetStatus> {
        let state = self.assemblies.get(id)?;
        Some(aggregate_status(
            state.statuses.values().map(|leaf| leaf.status),
        ))
    }

    /// One leaf's readiness. None for unknown instances and unknown leaf keys.
    pub fn assembly_component_status(&self, id: &str, key: &str) -> Option<AssetStatus> {
        self.assemblies
            .get(id)?
            .statuses
            .get(key)
            .map(|leaf| leaf.status)
    }

    /// One leaf's sanitized failure text (only while failed).
    pub fn assembly_component_error(&self, id: &str, key: &str) -> Option<&str> {
        self.assemblies
            .get(id)?
            .statuses
            .get(key)
            .and_then(|leaf| leaf.error.as_deref())
    }

    /// One leaf's non-terminal adapter warning (e.g. an unplayable requested clip).
    /// None while healthy, for unknown ids, and for procedural models.
    pub fn assembly_component_warning(&self, id: &str, key: &str) -> Option<&str> {
        self.assemblies
            .get(id)?
            .statuses
            .get(key)
            .and_then(|leaf| leaf.warning.as_deref())
    }

    /// Set/clear one leaf warning without changing readiness. The message is
    /// sanitized like a failure; identical repeated warnings are a no-op so the
    /// adapter can report every frame without churning `revision`. Warnings are
    /// runtime state only (no catalog rebuild).
    pub fn set_assembly_component_warning(
        &mut self,
        id: &str,
        key: &str,
        message: Option<&str>,
    ) -> Result<(), EngineError> {
        let Some(state) = self.assemblies.get(id) else {
            return Err(EngineError::UnknownAssembly { id: id.to_owned() });
        };
        let Some(leaf) = state.statuses.get(key) else {
            return Err(EngineError::UnknownAssemblyComponent {
                id: id.to_owned(),
                component: key.to_owned(),
            });
        };
        let next = message.map(sanitize_asset_error);
        if leaf.warning == next {
            return Ok(());
        }
        if let Some(leaf) = self
            .assemblies
            .get_mut(id)
            .and_then(|state| state.statuses.get_mut(key))
        {
            leaf.warning = next;
        }
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Report that one leaf's world instance spawned (and, when requested, its
    /// animation player was wired). Late callbacks after unload return
    /// `UnknownAssembly`; the adapter swallows that like the asset path.
    pub fn mark_assembly_component_ready(
        &mut self,
        id: &str,
        key: &str,
    ) -> Result<(), EngineError> {
        let Some(state) = self.assemblies.get(id) else {
            return Err(EngineError::UnknownAssembly { id: id.to_owned() });
        };
        let Some(leaf) = state.statuses.get(key) else {
            return Err(EngineError::UnknownAssemblyComponent {
                id: id.to_owned(),
                component: key.to_owned(),
            });
        };
        match leaf.status {
            AssetStatus::Ready => {
                self.clear_error();
                return Ok(());
            }
            AssetStatus::Failed => {
                return Err(EngineError::AssemblyStatusConflict {
                    id: id.to_owned(),
                    component: key.to_owned(),
                    status: AssetStatus::Failed.as_str(),
                    requested: AssetStatus::Ready.as_str(),
                });
            }
            AssetStatus::Pending => {}
        }
        if let Some(leaf) = self
            .assemblies
            .get_mut(id)
            .and_then(|state| state.statuses.get_mut(key))
        {
            leaf.status = AssetStatus::Ready;
            leaf.error = None;
            leaf.warning = None;
        }
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Report one leaf failure. Failed is terminal for this registration; retry is
    /// unload + load. ready -> failed is rejected (a spawned leaf must be
    /// unloaded, not relabelled); failed -> failed keeps the first message.
    pub fn mark_assembly_component_failed(
        &mut self,
        id: &str,
        key: &str,
        message: &str,
    ) -> Result<(), EngineError> {
        let Some(state) = self.assemblies.get(id) else {
            return Err(EngineError::UnknownAssembly { id: id.to_owned() });
        };
        let Some(leaf) = state.statuses.get(key) else {
            return Err(EngineError::UnknownAssemblyComponent {
                id: id.to_owned(),
                component: key.to_owned(),
            });
        };
        match leaf.status {
            AssetStatus::Failed => {
                self.clear_error();
                return Ok(());
            }
            AssetStatus::Ready => {
                return Err(EngineError::AssemblyStatusConflict {
                    id: id.to_owned(),
                    component: key.to_owned(),
                    status: AssetStatus::Ready.as_str(),
                    requested: AssetStatus::Failed.as_str(),
                });
            }
            AssetStatus::Pending => {}
        }
        let error = sanitize_asset_error(message);
        if let Some(leaf) = self
            .assemblies
            .get_mut(id)
            .and_then(|state| state.statuses.get_mut(key))
        {
            leaf.status = AssetStatus::Failed;
            leaf.error = Some(error);
            leaf.warning = None;
        }
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Effective desired playback for every leaf of a loaded assembly instance, in
    /// deterministic leaf order. The adapter clones this each frame; snapshot
    /// rows use the same source, so UI and renderer can never disagree.
    pub fn assembly_playback(&self, id: &str) -> Option<AssemblyPlayback> {
        let model = self.catalog.get(id)?;
        let descriptor = model.assembly.as_ref()?;
        let state = self.assemblies.get(id)?;
        let mut playback = AssemblyPlayback::new();
        // Direct group/leaf map lookups (no per-leaf descriptor scan): the adapter
        // and every snapshot poll call this, so it stays O(leaves).
        for leaf in &descriptor.leaves {
            let desired = match &leaf.animation_group {
                Some(group) => state.groups.get(group),
                None => state.leaves.get(&leaf.key),
            };
            if let Some(desired) = desired {
                playback.insert(
                    leaf.key.clone(),
                    AssemblyAnimationPlayback::from_state(desired),
                );
            }
        }
        Some(playback)
    }

    /// One leaf's effective playback (same source as `assembly_playback`).
    pub fn assembly_leaf_playback(&self, id: &str, key: &str) -> Option<AssemblyAnimationPlayback> {
        let model = self.catalog.get(id)?;
        let descriptor = model.assembly.as_ref()?;
        let state = self.assemblies.get(id)?;
        state
            .effective(descriptor, key)
            .map(AssemblyAnimationPlayback::from_state)
    }

    /// Apply one `animation_command_json` payload. Commands target a loaded
    /// instance and exactly one group or leaf component; omitted fields keep their
    /// current desired value. Animation state changes touch `revision` but never
    /// `catalog_revision`: the scene is not respawned.
    pub fn animation_command_json(&mut self, json: &str) -> Result<(), EngineError> {
        let command =
            AnimationCommand::parse(json).map_err(|error| EngineError::InvalidCommand {
                message: error.to_string(),
            })?;
        self.apply_animation_command(command)
    }

    pub fn apply_animation_command(
        &mut self,
        command: AnimationCommand,
    ) -> Result<(), EngineError> {
        match command {
            AnimationCommand::SetAnimation {
                target,
                group,
                component,
                clip,
                play,
                repeat,
                speed,
                time,
            } => {
                if clip.is_none()
                    && play.is_none()
                    && repeat.is_none()
                    && speed.is_none()
                    && time.is_none()
                {
                    return Err(EngineError::InvalidInput {
                        field: "animation command",
                        reason: "set_animation requires at least one of clip/play/repeat/speed/time",
                    });
                }
                if let Some(clip) = clip
                    && clip > crate::asset::MAX_ASSET_ANIMATION_CLIP
                {
                    return Err(EngineError::InvalidInput {
                        field: "animation clip",
                        reason: "clip index is outside the accepted range",
                    });
                }
                if let Some(speed) = speed
                    && (!speed.is_finite() || speed < 0.0 || speed > MAX_ASSEMBLY_SPEED)
                {
                    return Err(EngineError::InvalidInput {
                        field: "animation speed",
                        reason: "speed must be finite and within the documented range",
                    });
                }
                if let Some(time) = time
                    && (!time.is_finite() || time < 0.0 || time > MAX_ASSEMBLY_TIME)
                {
                    return Err(EngineError::InvalidInput {
                        field: "animation time",
                        reason: "time must be finite and within the documented range",
                    });
                }
                let Some(model) = self.catalog.get(&target) else {
                    return Err(EngineError::UnknownAssembly { id: target });
                };
                let Some(descriptor) = model.assembly.clone() else {
                    return Err(EngineError::UnknownAssembly { id: target });
                };
                let Some(state) = self.assemblies.get_mut(&target) else {
                    return Err(EngineError::UnknownAssembly { id: target });
                };
                let patch = AnimationPatch {
                    clip,
                    play,
                    repeat,
                    speed,
                    time,
                };
                match (group, component) {
                    (Some(group), None) => {
                        let Some(desired) = state.groups.get_mut(&group) else {
                            return Err(EngineError::UnknownAssemblyGroup { id: target, group });
                        };
                        desired.apply(patch);
                    }
                    (None, Some(component)) => {
                        let Some(leaf) =
                            descriptor.leaves.iter().find(|leaf| leaf.key == component)
                        else {
                            return Err(EngineError::UnknownAssemblyComponent {
                                id: target,
                                component,
                            });
                        };
                        if let Some(group) = &leaf.animation_group {
                            // Grouped leaves share state; per-leaf addressing is a
                            // convenience alias for its group, never a divergence.
                            let Some(desired) = state.groups.get_mut(group) else {
                                return Err(EngineError::UnknownAssemblyGroup {
                                    id: target,
                                    group: group.clone(),
                                });
                            };
                            desired.apply(patch);
                        } else {
                            let Some(desired) = state.leaves.get_mut(&component) else {
                                return Err(EngineError::UnknownAssemblyComponent {
                                    id: target,
                                    component,
                                });
                            };
                            desired.apply(patch);
                        }
                    }
                    _ => {
                        return Err(EngineError::InvalidInput {
                            field: "animation target",
                            reason: "specify exactly one of group or component",
                        });
                    }
                }
                self.clear_error();
                self.touch();
                Ok(())
            }
        }
    }

    /// Store adapter-measured source counts for a GLB URI. Any URI is accepted
    /// (library-only sources have no catalog row); identical reports are a
    /// no-op so a per-frame adapter poll cannot churn the snapshot revision.
    pub fn report_source_metrics(&mut self, uri: &str, metrics: SourceMetrics) {
        if self.source_metrics.get(uri) == Some(&metrics) {
            return;
        }
        self.source_metrics.insert(uri.to_owned(), metrics);
        self.touch();
    }

    pub fn source_metrics(&self, uri: &str) -> Option<SourceMetrics> {
        self.source_metrics.get(uri).copied()
    }

    /// External ids still awaiting an adapter result, in catalog (insertion) order.
    /// Deterministic because it walks the catalog, not the id-keyed map.
    pub fn pending_asset_ids(&self) -> Vec<&str> {
        self.catalog
            .models()
            .iter()
            .filter(|model| {
                self.assets
                    .get(&model.id)
                    .is_some_and(|state| state.status == AssetStatus::Pending)
            })
            .map(|model| model.id.as_str())
            .collect()
    }

    /// Report that the adapter finished loading/spawning an external asset.
    ///
    /// Contract (also documented in assets/README.md):
    ///   * pending -> ready: clears `asset.error`, clears `lastError`, touches
    ///     `revision`, and NOT `catalog_revision` (no scene respawn);
    ///   * ready -> ready: idempotent success, no revision change (a retried adapter
    ///     notification must not churn snapshot polls);
    ///   * failed -> ready: rejected with `AssetStatusConflict`; failed is terminal,
    ///     retry by unloading and registering again;
    ///   * unknown id, procedural id, or unloaded id: `UnknownAsset`.
    pub fn mark_asset_ready(&mut self, id: &str) -> Result<(), EngineError> {
        let Some(state) = self.assets.get(id) else {
            return Err(EngineError::UnknownAsset { id: id.to_owned() });
        };
        match state.status {
            AssetStatus::Ready => {
                self.clear_error();
                return Ok(());
            }
            AssetStatus::Failed => {
                return Err(EngineError::AssetStatusConflict {
                    id: id.to_owned(),
                    status: AssetStatus::Failed.as_str(),
                    requested: AssetStatus::Ready.as_str(),
                });
            }
            AssetStatus::Pending => {}
        }
        // Re-borrow after the immutable check so the state write and the engine
        // bookkeeping do not overlap.
        if let Some(state) = self.assets.get_mut(id) {
            state.status = AssetStatus::Ready;
            state.error = None;
        }
        // Readiness is state, not geometry: catalog_revision stays put so the
        // renderer keeps its existing scene. `revision` advances for snapshot polls.
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Report that the adapter could not load/spawn an external asset. The message
    /// is sanitized (single printable line, <= MAX_ASSET_ERROR_LEN) and stored on
    /// the asset row; the full raw text belongs in adapter logs.
    ///
    /// Contract:
    ///   * pending -> failed: status/error set, `lastError` cleared (this call
    ///     succeeded; the failure detail is `asset.error`), `revision` touches,
    ///     `catalog_revision` does not;
    ///   * failed -> failed: idempotent success that KEEPS the first error message
    ///     (deterministic snapshots; retry = unload + reload);
    ///   * ready -> failed: rejected with `AssetStatusConflict` (a spawned scene
    ///     must be unloaded rather than relabeled);
    ///   * unknown/procedural/unloaded id: `UnknownAsset`.
    pub fn mark_asset_failed(&mut self, id: &str, message: &str) -> Result<(), EngineError> {
        let Some(state) = self.assets.get(id) else {
            return Err(EngineError::UnknownAsset { id: id.to_owned() });
        };
        match state.status {
            AssetStatus::Failed => {
                self.clear_error();
                return Ok(());
            }
            AssetStatus::Ready => {
                return Err(EngineError::AssetStatusConflict {
                    id: id.to_owned(),
                    status: AssetStatus::Ready.as_str(),
                    requested: AssetStatus::Failed.as_str(),
                });
            }
            AssetStatus::Pending => {}
        }
        let error = sanitize_asset_error(message);
        if let Some(state) = self.assets.get_mut(id) {
            state.status = AssetStatus::Failed;
            state.error = Some(error);
        }
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Remove a loaded model root plus its runtime pose. This is the actual model
    /// unload path (not just hiding/filtering a snapshot row): the next snapshot has
    /// no entity/model row and the Bevy adapter rebuilds from `catalog_revision`.
    /// For an external record this also drops its pending/ready/failed asset row, so
    /// a late adapter callback fails with `UnknownAsset` instead of resurrecting
    /// state (unload + reload is the documented retry path).
    ///
    /// Contract:
    ///   * unknown id -> `UnknownEntity` recorded in `lastError`; catalog, selection,
    ///     control, view, and camera are untouched (same typed-error shape as
    ///     select/take_control);
    ///   * success -> the model is gone from the next snapshot, `catalogRevision`
    ///     increases exactly once, `revision` touches exactly once, `lastError` clears;
    ///   * if the removed root was selected OR controlled, every reference to it is
    ///     cleared, movement resets, view returns to orbit, and the camera frames the
    ///     remaining scene. `scene_center_radius` supplies the finite empty-scene
    ///     fallback ([0,1.5,0], radius 10), so no stale POV distance=0 survives;
    ///   * if the removed root was not a target, selection/control/camera keep their
    ///     current state. The one exception is the initial `auto_frame` loading phase:
    ///     it mirrors load_model_json by re-framing the union of remaining models.
    ///
    /// Renderer note: cinematic-bevy's `sync_models` already despawns every previous
    /// root (and despawns its ChildOf descendants) and releases the stored mesh /
    /// material handles before spawning the current catalog whenever the revision
    /// changes, so removal needs no renderer edit.
    pub fn unload_model(&mut self, id: &str) -> Result<(), EngineError> {
        // Capture this before removal: the source model owns the registered cutscene
        // definition, so removing it must stop the timeline and release its camera.
        let active_source_removed = self
            .active_cutscene
            .as_ref()
            .is_some_and(|active| active.source_model_id == id);
        let Some(_removed) = self.catalog.remove(id) else {
            let error = EngineError::UnknownEntity { id: id.to_owned() };
            self.fail(error.to_string());
            return Err(error);
        };
        // Runtime pose shares the model-id key; retaining it would leak a stale
        // offset/heading into a later reload of the same authored source. Asset
        // readiness is removed too: an unload during pending must forget the id, so
        // a late adapter callback gets UnknownAsset instead of resurrecting state.
        self.runtime.remove(id);
        self.assets.remove(id);
        // Assembly instance readiness/animation state dies with the instance;
        // library definitions deliberately persist (the adapter keeps source
        // handles alive for them, so a reload is fetch-free).
        self.assemblies.remove(id);
        self.catalog_revision = self.catalog_revision.saturating_add(1);
        if active_source_removed {
            // Normal unload restores the reserved pre-cutscene camera/view; with a
            // controlled entity the reservation is discarded and the possession
            // camera survives. The selected/controlled handling below may then
            // deliberately re-frame the remaining scene if the removed root owned
            // possession/selection.
            self.stop_cutscene_internal();
        }

        let was_selected = self.selection.as_deref() == Some(id);
        let was_controlled = self.controlled.as_deref() == Some(id);
        if was_selected {
            self.selection = None;
        }
        if was_controlled {
            self.controlled = None;
        }

        if was_selected || was_controlled {
            // POV leaves camera.distance at 0 and a target far along the old
            // heading; follow keeps chasing a dead id. Clear both possession input
            // and selection-derived camera state, then frame what remains.
            self.movement = MovementInput::default();
            self.view = ViewMode::Orbit;
            let (center, radius) = self.scene_center_radius();
            self.camera.target = center;
            self.camera.distance = frame_distance(radius);
            // Orbit angles are stored even while in follow/POV, so keep the user's
            // view direction and only replace the stale target/distance.
            self.refresh_camera();
        } else if self.auto_frame {
            // Before the first explicit camera/selection action, load_model_json
            // re-frames the union on every append; an unload in that phase should
            // keep the same scripted-setup framing semantics.
            self.frame_scene();
        }
        self.clear_error();
        self.touch();
        Ok(())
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
            ControlRequest::PlayCutscene { id } => self.play_cutscene(&id),
            ControlRequest::PauseCutscene => self.pause_cutscene(),
            ControlRequest::ResumeCutscene => self.resume_cutscene(),
            ControlRequest::SeekCutscene { time } => self.seek_cutscene(time),
            ControlRequest::StopCutscene => self.stop_cutscene(),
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
        // Presentation overrides are still applied while paused, so focus the root
        // where it is actually rendered. Pausing first makes the user's camera action
        // win over any remaining playback.
        let pose = self.effective_pose(id).unwrap_or_default();
        self.pause_cutscene_for_user();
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
        self.pause_cutscene_for_user();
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
        // Possession always wins over a timeline: freeze the cutscene and drop the
        // cinematic camera immediately, then continue with the user's chase camera.
        self.pause_cutscene_for_user();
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
        self.pause_cutscene_for_user();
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
        self.pause_cutscene_for_user();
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
        // Even a POV no-op is user intent; pause any live cinematic camera first so
        // the next frame cannot overwrite the view the user expects to keep.
        self.pause_cutscene_for_user();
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
        self.pause_cutscene_for_user();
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

    // ---- cutscene control ---------------------------------------------------

    /// Start a registered cutscene by its `cutscene.id`. The pre-cutscene camera
    /// and view are reserved for `stop_cutscene`. Playing while an entity is
    /// controlled is rejected (user possession wins; no secret camera teleport).
    pub fn play_cutscene(&mut self, cutscene_id: &str) -> Result<(), EngineError> {
        if let Some(controlled) = &self.controlled {
            return Err(EngineError::CutsceneWhileControlled {
                id: cutscene_id.to_owned(),
                controlled: controlled.clone(),
            });
        }
        let (source_model_id, definition) = self
            .catalog
            .cutscene(cutscene_id)
            .map(|(model, cutscene)| (model.id.clone(), cutscene.clone()))
            .ok_or_else(|| EngineError::UnknownCutscene {
                id: cutscene_id.to_owned(),
            })?;

        // Starting another cutscene must not discard the original reservation while a
        // previous timeline is still playing/paused: a stop should return to the camera
        // the user had before the first timeline. A Completed timeline no longer owns
        // the camera, so starting from it saves the current (user-visible) camera anew.
        let saved = match self.active_cutscene.take() {
            Some(previous)
                if matches!(
                    previous.status,
                    CutsceneStatus::Playing | CutsceneStatus::Paused
                ) =>
            {
                previous.saved
            }
            _ => SavedCamera {
                camera: self.camera.clone(),
                view: self.view,
            },
        };
        self.apply_cutscene_camera(&definition, 0.0);
        self.active_cutscene = Some(ActiveCutscene {
            id: cutscene_id.to_owned(),
            source_model_id,
            status: CutsceneStatus::Playing,
            time: 0.0,
            saved,
        });
        self.auto_frame = false;
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Freeze the timeline clock and release camera ownership. Idempotent when
    /// already paused; errors when nothing is playing/paused. Ambient waves use
    /// the renderer's world clock and keep moving while the timeline is paused.
    pub fn pause_cutscene(&mut self) -> Result<(), EngineError> {
        match self.cutscene_status() {
            CutsceneStatus::Playing => {
                if let Some(active) = &mut self.active_cutscene {
                    active.status = CutsceneStatus::Paused;
                }
                self.clear_error();
                self.touch();
                Ok(())
            }
            CutsceneStatus::Paused => {
                self.clear_error();
                Ok(())
            }
            CutsceneStatus::Idle | CutsceneStatus::Completed => Err(EngineError::NoActiveCutscene),
        }
    }

    /// Resume a paused timeline at the authoritative cutscene camera. Rejected while
    /// an entity is controlled: resuming must never yank the camera away from the
    /// keyboard owner. Release and resume explicitly.
    pub fn resume_cutscene(&mut self) -> Result<(), EngineError> {
        if let Some(controlled) = &self.controlled {
            let id = self
                .active_cutscene
                .as_ref()
                .map(|active| active.id.clone())
                .unwrap_or_default();
            return Err(EngineError::ResumeWhileControlled {
                id,
                controlled: controlled.clone(),
            });
        }
        let Some(active) = &self.active_cutscene else {
            return Err(EngineError::NoActiveCutscene);
        };
        match active.status {
            CutsceneStatus::Playing => {
                self.clear_error();
                Ok(())
            }
            CutsceneStatus::Paused => {
                let id = active.id.clone();
                let time = active.time;
                let definition = self
                    .cutscene_definition(&id)
                    .cloned()
                    .ok_or_else(|| EngineError::UnknownCutscene { id: id.clone() })?;
                if let Some(active) = &mut self.active_cutscene {
                    active.status = CutsceneStatus::Playing;
                }
                self.apply_cutscene_camera(&definition, time);
                self.clear_error();
                self.touch();
                Ok(())
            }
            CutsceneStatus::Idle | CutsceneStatus::Completed => Err(EngineError::CutsceneNotPaused),
        }
    }

    /// Scrub to `time` seconds, clamped to [0, duration]. Works while playing or
    /// paused (and while completed, where scrubbing backwards becomes paused).
    /// A paused seek still updates the camera pose to the scrubbed frame; while an
    /// entity is controlled the clock changes but the owner's camera is untouched.
    pub fn seek_cutscene(&mut self, time: f64) -> Result<(), EngineError> {
        if !time.is_finite() {
            return Err(EngineError::InvalidInput {
                field: "cutscene time",
                reason: "must be finite",
            });
        }
        let Some(active) = &self.active_cutscene else {
            return Err(EngineError::NoActiveCutscene);
        };
        let id = active.id.clone();
        let status = active.status;
        let definition = self
            .cutscene_definition(&id)
            .cloned()
            .ok_or_else(|| EngineError::UnknownCutscene { id: id.clone() })?;
        let clamped = time.clamp(0.0, definition.duration);
        let next_status = if status == CutsceneStatus::Completed && clamped < definition.duration {
            CutsceneStatus::Paused
        } else {
            status
        };
        // A controlled entity owns the camera. Scrub the clock/state, but never
        // overwrite the keyboard owner's view; resume remains rejected while
        // controlled, so the cinematic camera is re-applied only after release.
        let camera_owned_by_user = self.controlled.is_some();
        if let Some(active) = &mut self.active_cutscene {
            active.time = clamped;
            active.status = next_status;
        }
        if !camera_owned_by_user {
            self.apply_cutscene_camera(&definition, clamped);
        }
        self.clear_error();
        self.touch();
        Ok(())
    }

    /// Return to Idle. With no controlled entity this restores the camera/view
    /// reserved before play; while an entity is controlled it discards the timeline
    /// and reservation WITHOUT touching the user's possession camera or view. Safe
    /// with no active cutscene (no-op). Never releases possession: unload/control
    /// code owns that policy separately.
    pub fn stop_cutscene(&mut self) -> Result<(), EngineError> {
        let was_active = self.stop_cutscene_internal();
        self.clear_error();
        if was_active {
            self.touch();
        }
        Ok(())
    }

    // ---- per-frame tick (called by cinematic-bevy) --------------------------

    /// Advance an active cutscene timeline and possession movement by `dt` seconds.
    ///
    /// `host_movement` is the keyboard state for this frame (Bevy supplies it); it
    /// is summed with the persistent wrapper analog axes. dt is clamped to 250 ms
    /// so a backgrounded tab cannot teleport the entity or jump the timeline. The
    /// timeline ticks even with no controlled entity; movement/no-cutscene idle
    /// ticks still leave the revision untouched so snapshot polling stays quiet.
    pub fn advance(&mut self, dt_seconds: f32, host_movement: MovementInput) {
        let dt = clamp_finite(dt_seconds, 0.0, 0.25, 0.0);
        if dt == 0.0 {
            return;
        }
        // Timeline first: it must advance even when nothing is controlled. The same
        // dt clamp protects a backgrounded tab, matching movement integration.
        let mut changed = self.advance_cutscene(dt);

        if let Some(id) = self.controlled.clone()
            && let Some(model) = self.catalog.get(&id)
        {
            let input = MovementInput::combined(self.movement, host_movement);
            if !input.is_zero() {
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
                changed = true;
            }
        }

        if changed {
            self.touch();
        }
    }

    /// Advance an active timeline. Returns true when lifecycle/time/camera changed.
    /// Non-loop completion holds the final camera pose (Completed) without touching
    /// the camera again; loop wraps at duration. Paused/Completed are stable ticks.
    fn advance_cutscene(&mut self, dt: f32) -> bool {
        let Some(active) = &self.active_cutscene else {
            return false;
        };
        if active.status != CutsceneStatus::Playing {
            return false;
        }
        let id = active.id.clone();
        let Some(definition) = self.cutscene_definition(&id).cloned() else {
            // The source model vanished without the engine cleanup path (defensive):
            // restore the reserved camera/view instead of leaving a cinematic camera.
            self.stop_cutscene_internal();
            return true;
        };
        let mut time = active.time + dt as f64;
        let mut completed = false;
        if definition.looping && definition.duration > 0.0 {
            // Wrap into [0, duration); the camera samples the wrapped time directly,
            // so a loop never accumulates an ever-growing clock.
            time = time.rem_euclid(definition.duration);
        } else if time >= definition.duration {
            time = definition.duration;
            completed = true;
        }
        if let Some(active) = &mut self.active_cutscene {
            active.time = time;
            if completed {
                active.status = CutsceneStatus::Completed;
            }
        }
        self.apply_cutscene_camera(&definition, time);
        true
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
            cutscene: self.cutscene_metadata(),
            entities: self
                .catalog
                .models()
                .iter()
                .map(|model| self.entity_summary_for_model(model))
                .collect(),
            models: self
                .catalog
                .models()
                .iter()
                .map(|model| self.model_summary_for_model(model))
                .collect(),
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
        let base = self.runtime.get(&model.id).copied().unwrap_or_default();
        let pose = self.presentation_pose(model, base);
        // Assembly rows report measured instance counts only once every leaf's
        // source has been measured; until then the metric stays 0 (never invented)
        // and the additive `assembly.measured` row is absent. The structural part
        // count is the resolved leaf count.
        let assembly = self.assembly_summary_for_model(model);
        let assembly_measured = assembly.as_ref().and_then(|summary| summary.measured);
        let (vertices, triangles, parts) = match &assembly {
            Some(summary) => (
                assembly_measured
                    .map(|metrics| metrics.vertices)
                    .unwrap_or(0),
                assembly_measured
                    .map(|metrics| metrics.triangles)
                    .unwrap_or(0),
                summary.component_count,
            ),
            None => (model.vertex_count, model.triangle_count, model.part_count()),
        };
        let kind = if assembly.is_some() {
            "assembly"
        } else {
            "model"
        };
        EntitySummary {
            id: model.id.clone(),
            name: model.name.clone(),
            group: model.group.clone(),
            kind,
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
                vertices,
                triangles,
                parts,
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
            asset: self.asset_summary_for_model(model),
            assembly,
        }
    }

    /// Compact asset row for snapshots. Procedural models have no descriptor and
    /// therefore no row. Status is read from the engine map (not the model), which
    /// is what lets readiness change without a catalog rebuild. `measured` is the
    /// adapter-reported source metric for this URI, absent until measured.
    fn asset_summary_for_model(&self, model: &GeneratedModel) -> Option<AssetSummary> {
        let descriptor = model.asset.as_ref()?;
        let state = self.assets.get(&model.id);
        Some(AssetSummary {
            uri: descriptor.uri.clone(),
            scene: descriptor.scene,
            animation: descriptor.animation.clone(),
            // Defensive fallback: every external model is inserted together with its
            // pending state, so a missing row can only mean a future code path forgot
            // the insert; reporting "pending" never fabricates readiness.
            status: state
                .map(|state| state.status)
                .unwrap_or(AssetStatus::Pending)
                .as_str(),
            error: state.and_then(|state| state.error.clone()),
            measured: self.source_metrics.get(&descriptor.uri).copied(),
        })
    }

    /// Assembly row built from the immutable descriptor + mutable runtime state.
    /// One row per resolved leaf, deterministic descriptor order.
    fn assembly_summary_for_model(&self, model: &GeneratedModel) -> Option<AssemblySummary> {
        let descriptor = model.assembly.as_ref()?;
        let state = self.assemblies.get(&model.id);
        let playback = self.assembly_playback(&model.id);
        let components = descriptor
            .leaves
            .iter()
            .map(|leaf| {
                let status = state
                    .and_then(|state| state.statuses.get(&leaf.key))
                    .map(|status| (status.status, status.error.clone(), status.warning.clone()))
                    .unwrap_or((AssetStatus::Pending, None, None));
                let leaf_playback = playback
                    .as_ref()
                    .and_then(|playback| playback.get(&leaf.key))
                    .map(AssemblyAnimationSummary::from_playback)
                    // Defensive fallback: a leaf always has an effective desired
                    // state; report the neutral state instead of inventing playback.
                    .unwrap_or_else(|| {
                        AssemblyAnimationSummary::from_playback(&AssemblyAnimationPlayback {
                            clip: None,
                            play: true,
                            repeat: true,
                            speed: 1.0,
                            time: None,
                            generation: 0,
                        })
                    });
                AssemblyComponentSummary {
                    key: leaf.key.clone(),
                    asset_id: leaf.asset_id.clone(),
                    uri: leaf.uri.clone(),
                    group: leaf.animation_group.clone(),
                    status: status.0.as_str(),
                    error: status.1,
                    warning: status.2,
                    animation: leaf_playback,
                    measured: self.source_metrics.get(&leaf.uri).copied(),
                }
            })
            .collect::<Vec<_>>();
        let measured = self.assembly_measured(descriptor);
        Some(AssemblySummary {
            definition_id: descriptor.definition_id.clone(),
            generation: descriptor.generation,
            status: aggregate_status(components.iter().map(|component| match component.status {
                "ready" => AssetStatus::Ready,
                "failed" => AssetStatus::Failed,
                _ => AssetStatus::Pending,
            }))
            .as_str(),
            component_count: components.len(),
            components,
            measured,
        })
    }

    /// Per-instance aggregate of adapter-measured source metrics. Returns None
    /// unless EVERY leaf's source has been measured, so a partial sum can never be
    /// read as the instance total.
    fn assembly_measured(&self, descriptor: &AssemblyDescriptor) -> Option<SourceMetrics> {
        let mut total = SourceMetrics::default();
        for leaf in &descriptor.leaves {
            total = total.saturating_add(*self.source_metrics.get(&leaf.uri)?);
        }
        Some(total)
    }

    fn model_summary_for_model(&self, model: &GeneratedModel) -> ModelSummary {
        let assembly = self.assembly_summary_for_model(model);
        let assembly_measured = assembly.as_ref().and_then(|summary| summary.measured);
        ModelSummary {
            id: model.id.clone(),
            name: model.name.clone(),
            group: model.group.clone(),
            vertices: assembly_measured
                .map(|metrics| metrics.vertices)
                .unwrap_or(model.vertex_count),
            triangles: assembly_measured
                .map(|metrics| metrics.triangles)
                .unwrap_or(model.triangle_count),
            parts: assembly
                .as_ref()
                .map(|summary| summary.component_count)
                .unwrap_or_else(|| model.part_count()),
            // "loaded" means registered in the catalog (the model row exists), not
            // GPU readiness. External readiness is the separate `asset.status`; this
            // keeps the historical meaning for procedural rows unchanged.
            loaded: true,
            asset: self.asset_summary_for_model(model),
            assembly,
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
        let pose = self.presentation_pose(model, self.runtime.get(id).copied().unwrap_or_default());
        Some((
            add(model.bounds.center(), pose.offset),
            model.bounds.radius(),
        ))
    }

    fn scene_center_radius(&self) -> ([f32; 3], f32) {
        let mut union = None;
        for model in self.catalog.models() {
            let pose = self.presentation_pose(
                model,
                self.runtime.get(&model.id).copied().unwrap_or_default(),
            );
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

    /// User camera/selection/possession actions freeze a live timeline instead of
    /// letting the next tick overwrite the user's input. No revision touch here:
    /// the caller already touches once for its own action.
    fn pause_cutscene_for_user(&mut self) {
        if let Some(active) = &mut self.active_cutscene
            && active.status == CutsceneStatus::Playing
        {
            active.status = CutsceneStatus::Paused;
        }
    }

    /// Write an interpolated camera pose and keep the orbit angles/distance in sync
    /// with it. If the user pauses/orbits from here, their drag starts from the
    /// cinematic view rather than stale pre-cutscene angles.
    fn apply_cutscene_camera(&mut self, definition: &Cutscene, time: f64) {
        let Some((position, target)) = sample_camera(definition, time) else {
            return;
        };
        self.camera.position = position;
        self.camera.target = target;
        // Spherical orbit angles describe the camera's offset FROM the target:
        // refresh_camera reconstructs position = target + distance*(dir). The delta
        // must therefore be position-target. Using target-position mirrored yaw by
        // 180° and negated pitch, so the first paused orbit/zoom teleported the
        // camera through the target (often underwater) on the next refresh.
        let delta = [
            position[0] - target[0],
            position[1] - target[1],
            position[2] - target[2],
        ];
        let distance = (delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2]).sqrt();
        if distance.is_finite() && distance > 1.0e-6 {
            self.camera.distance = distance.clamp(MIN_ZOOM_DISTANCE, MAX_ZOOM_DISTANCE);
            self.camera.yaw_deg = wrap_degrees(delta[0].atan2(delta[2]).to_degrees());
            self.camera.pitch_deg = (delta[1] / distance)
                .asin()
                .to_degrees()
                .clamp(MIN_PITCH_DEG, MAX_PITCH_DEG);
        }
    }

    /// Drop the active timeline. Returns whether anything was active; callers
    /// decide whether to touch revision. If an entity is controlled, the user owns
    /// the camera: discard the saved reservation and keep the current camera/view
    /// byte-for-byte (no stop or source-unload may steal possession). Otherwise
    /// restore the reserved pre-play camera/view and revalidate it.
    fn stop_cutscene_internal(&mut self) -> bool {
        let Some(active) = self.active_cutscene.take() else {
            return false;
        };
        if self.controlled.is_some() {
            // The reservation is intentionally dropped, not restored: a later
            // release must not silently resurrect a pre-play camera. `refresh_camera`
            // is deliberately skipped so the possession camera/angles are unchanged.
            return true;
        }
        self.camera = active.saved.camera;
        self.view = active.saved.view;
        // Revalidate restored follow/POV targets without discarding the saved orbit
        // angles/distance (refresh recomputes them for the current scene). The empty
        // scene fallback in scene_center_radius keeps this finite after a source
        // unload removes the last model.
        self.refresh_camera();
        true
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
