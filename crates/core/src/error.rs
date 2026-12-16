// Error types. Every public entry point returns a typed Result; no input path
// panics. `Display` text is stable enough for the wasm facade to hand to JS and
// for snapshots' `lastError` field, so keep messages descriptive and avoid
// embedding debug-only formatting.
use thiserror::Error;

/// A failure while parsing/validating/generating one authored model.
///
/// The path in each variant is the authored node path (`modelId/partName` or
/// `modelId/group/partName`) so a third-party generator can point at the bad node.
/// Limits referenced here are public constants in `schema.rs`.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ModelError {
    #[error("invalid model JSON: {message}")]
    Json { message: String },

    #[error("model schema must be \"{expected}\", got \"{actual}\"")]
    WrongSchema {
        expected: &'static str,
        actual: String,
    },

    #[error("model id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,127}}, got \"{id}\"")]
    InvalidModelId { id: String },

    #[error("model \"{id}\" is already loaded")]
    DuplicateModelId { id: String },

    #[error("cutscene \"{id}\" is already registered by loaded model \"{registered_by}\"")]
    DuplicateCutsceneId { id: String, registered_by: String },

    #[error(
        "model has {count} animated vertices, exceeding the {max}-vertex per-frame animation budget"
    )]
    AnimatedVertexBudgetExceeded { count: usize, max: usize },

    #[error("model name must be 1..=128 non-blank characters, got \"{name}\"")]
    InvalidModelName { name: String },

    #[error("model group must match [A-Za-z0-9][A-Za-z0-9._-]{{0,63}}, got \"{group}\"")]
    InvalidModelGroup { group: String },

    #[error("model node at \"{path}\" has neither geometry nor parts")]
    EmptyNode { path: String },

    #[error("composite geometry at \"{path}\" must contain at least one part")]
    EmptyComposite { path: String },

    #[error("model node at \"{path}\" is nested deeper than the {max}-level limit")]
    TooDeep { path: String, max: usize },

    #[error("model has {count} parts, exceeding the {max}-part limit")]
    TooManyParts { count: usize, max: usize },

    #[error("duplicate part path \"{path}\" (part names must be unique within their group)")]
    DuplicatePartPath { path: String },

    #[error("invalid field \"{field}\" at \"{path}\": {reason}")]
    InvalidValue {
        path: String,
        field: &'static str,
        reason: String,
    },

    #[error("part \"{path}\" has {count} vertices, exceeding the {max}-vertex part budget")]
    PartVertexBudgetExceeded {
        path: String,
        count: usize,
        max: usize,
    },

    #[error("model has {count} vertices, exceeding the {max}-vertex model budget")]
    ModelVertexBudgetExceeded { count: usize, max: usize },

    #[error("generated mesh for \"{path}\" is invalid: {reason}")]
    InvalidGeneratedMesh { path: String, reason: String },

    #[error("model \"{id}\" is authored with controllable=false and cannot be possessed")]
    NotControllable { id: String },
}

impl ModelError {
    /// Internal generator sanity failure. This is not reachable through authored
    /// JSON if the builders are correct; it exists so tests can assert the mesh
    /// invariant instead of panicking inside the library.
    pub(crate) fn internal_mesh(path: &str, reason: impl Into<String>) -> Self {
        Self::InvalidGeneratedMesh {
            path: path.to_owned(),
            reason: reason.into(),
        }
    }
}

/// A failure while parsing/validating one external-asset manifest
/// (`cinematic.asset/v1`, see asset.rs). Separate from `ModelError` because the
/// documents are different formats with different invariants; the error surface is
/// deliberately shaped the same (path + field + reason) so the wasm facade can hand
/// `Display` text to JS identically.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AssetError {
    #[error("invalid asset JSON: {message}")]
    Json { message: String },

    #[error("asset schema must be \"{expected}\", got \"{actual}\"")]
    WrongSchema {
        expected: &'static str,
        actual: String,
    },

    #[error("asset id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,127}}, got \"{id}\"")]
    InvalidAssetId { id: String },

    #[error("asset name must be 1..=128 non-blank characters, got \"{name}\"")]
    InvalidAssetName { name: String },

    #[error("asset group must match [A-Za-z0-9][A-Za-z0-9._-]{{0,63}}, got \"{group}\"")]
    InvalidAssetGroup { group: String },

    #[error("invalid field \"{field}\" at \"{path}\": {reason}")]
    InvalidValue {
        path: String,
        field: &'static str,
        reason: String,
    },
}

/// A failure while parsing/validating/resolving an assembly library document
/// (`cinematic.assembly/v1`, see assembly.rs). Kept separate from `ModelError` and
/// `AssetError`: the formats are different documents with different invariants,
/// while the error surface is deliberately shaped the same (path + field + reason).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AssemblyError {
    #[error("invalid assembly JSON: {message}")]
    Json { message: String },

    #[error("assembly schema must be \"{expected}\", got \"{actual}\"")]
    WrongSchema {
        expected: &'static str,
        actual: String,
    },

    #[error("assembly id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,127}}, got \"{id}\"")]
    InvalidAssemblyId { id: String },

    #[error("assembly name must be 1..=128 non-blank characters, got \"{name}\"")]
    InvalidAssemblyName { name: String },

    #[error("assembly group must match [A-Za-z0-9][A-Za-z0-9._-]{{0,63}}, got \"{group}\"")]
    InvalidAssemblyGroup { group: String },

    #[error("assembly \"{id}\" has no components")]
    EmptyComponents { id: String },

    #[error("assembly \"{id}\" has {count} components, exceeding the {max}-component limit")]
    TooManyComponents {
        id: String,
        count: usize,
        max: usize,
    },

    #[error("assembly resolution produced {count} leaves, exceeding the {max}-leaf instance limit")]
    TooManyLeaves {
        id: String,
        count: usize,
        max: usize,
    },

    #[error("assembly \"{id}\" nests deeper than the {max}-definition depth limit")]
    TooDeep { id: String, max: usize },

    #[error("assembly \"{id}\" has more than {max} animation groups")]
    TooManyGroups {
        id: String,
        count: usize,
        max: usize,
    },

    #[error("assembly \"{id}\" has duplicate component name \"{name}\"")]
    DuplicateComponentName { id: String, name: String },

    #[error("nested assembly cycle: {chain}")]
    Cycle { chain: String },

    #[error("animation group \"{name}\" is declared with conflicting states by nested definitions")]
    AnimationGroupConflict { name: String },

    #[error("{kind} library id \"{id}\" is already registered with different content")]
    LibraryConflict { kind: &'static str, id: String },

    #[error("unknown library asset \"{id}\" referenced at \"{path}\"")]
    UnknownLibraryAsset { id: String, path: String },

    #[error("unknown library assembly \"{id}\" referenced at \"{path}\"")]
    UnknownLibraryAssembly { id: String, path: String },

    #[error("asset library id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,127}}, got \"{id}\"")]
    InvalidAssetId { id: String },

    #[error("asset name must be 1..=128 non-blank characters, got \"{name}\"")]
    InvalidAssetName { name: String },

    #[error("asset group must match [A-Za-z0-9][A-Za-z0-9._-]{{0,63}}, got \"{group}\"")]
    InvalidAssetGroup { group: String },

    #[error("asset schema must be \"{expected}\", got \"{actual}\"")]
    WrongAssetSchema {
        expected: &'static str,
        actual: String,
    },

    #[error("invalid field \"{field}\" at \"{path}\": {reason}")]
    InvalidValue {
        path: String,
        field: &'static str,
        reason: String,
    },
}

/// A failure from a control request. Kept separate from `ModelError` because
/// these are recoverable UI interactions: the snapshot remains valid and the
/// previous state (selection/control/view/camera) is preserved.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum EngineError {
    #[error("unknown entity \"{id}\"")]
    UnknownEntity { id: String },

    #[error("entity \"{id}\" cannot be possessed (controllable=false)")]
    NotControllable { id: String },

    #[error("unknown view \"{view}\"; expected orbit, follow, or pov")]
    InvalidView { view: String },

    #[error("{view} view requires a selected or controlled entity")]
    ViewRequiresTarget { view: &'static str },

    #[error("invalid input \"{field}\": {reason}")]
    InvalidInput {
        field: &'static str,
        reason: &'static str,
    },

    #[error("invalid control command: {message}")]
    InvalidCommand { message: String },

    #[error("unknown cutscene \"{id}\" (not registered by a loaded model)")]
    UnknownCutscene { id: String },

    #[error("cannot start cutscene \"{id}\" while controlling entity \"{controlled}\"")]
    CutsceneWhileControlled { id: String, controlled: String },

    #[error("cannot resume cutscene \"{id}\" while controlling entity \"{controlled}\"")]
    ResumeWhileControlled { id: String, controlled: String },

    #[error("no cutscene is playing or paused")]
    NoActiveCutscene,

    #[error("cutscene is not paused")]
    CutsceneNotPaused,

    #[error(
        "entity \"{id}\" is not a registered external asset (procedural roots and unloaded ids have no asset status)"
    )]
    UnknownAsset { id: String },

    #[error("external asset \"{id}\" is {status}; transition to {requested} is not allowed")]
    AssetStatusConflict {
        id: String,
        status: &'static str,
        requested: &'static str,
    },

    #[error("entity \"{id}\" is not a loaded assembly instance")]
    UnknownAssembly { id: String },

    #[error("assembly \"{id}\" has no component \"{component}\"")]
    UnknownAssemblyComponent { id: String, component: String },

    #[error("assembly \"{id}\" has no animation group \"{group}\"")]
    UnknownAssemblyGroup { id: String, group: String },

    #[error(
        "assembly \"{id}\" component \"{component}\" is {status}; transition to {requested} is not allowed"
    )]
    AssemblyStatusConflict {
        id: String,
        component: String,
        status: &'static str,
        requested: &'static str,
    },

    #[error("asset load failed: {0}")]
    Asset(#[from] AssetError),

    #[error("assembly load failed: {0}")]
    Assembly(#[from] AssemblyError),

    #[error("model load failed: {0}")]
    Model(#[from] ModelError),
}
