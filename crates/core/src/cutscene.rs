// Pure camera/entity-track sampling for authored cutscenes.
//
// The timeline is data: an ordered, strictly increasing list of camera keys plus
// optional presentation tracks for loaded model roots. Interpolation runs here so
// core tests can pin the exact motion without a GPU, and the engine can call the
// same functions from wasm/native ticks.
//
// EASING: every key owns the segment that starts at it. `smoothstep` is the
// default (t*t*(3-2t)); `linear` is available per key. A time before the first
// key holds the first pose, a time at/after the last key holds the last pose.
use serde::{Deserialize, Serialize};

use crate::schema::{CameraEasing, CameraKey, Cutscene, EntityKey, EntityTrack};

/// Renderer-facing cutscene lifecycle. Stored in snapshots as snake_case strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CutsceneStatus {
    Idle,
    Playing,
    Paused,
    Completed,
}

impl CutsceneStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Playing => "playing",
            Self::Paused => "paused",
            Self::Completed => "completed",
        }
    }
}

/// Compact snapshot metadata. Deliberately excludes camera/track key arrays and
/// any geometry: dashboards only need identity, lifecycle, clock, and warnings.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CutsceneMetadata {
    /// Registered cutscene id, or null while no cutscene is active.
    pub id: Option<String>,
    pub status: &'static str,
    pub time: f64,
    pub duration: f64,
    /// True only while the timeline is actively driving the camera. Paused and
    /// Completed keep the current camera pose but do not fight user input.
    pub camera_active: bool,
    /// Track targets that are not loaded. Reported instead of throwing/autoloading;
    /// order follows the authored track order.
    pub unresolved_targets: Vec<String>,
}

impl CutsceneMetadata {
    pub fn idle() -> Self {
        Self {
            id: None,
            status: CutsceneStatus::Idle.as_str(),
            time: 0.0,
            duration: 0.0,
            camera_active: false,
            unresolved_targets: Vec::new(),
        }
    }
}

/// Sample the camera at `time`. Returns (position, target) in shared world space.
/// Authored camera keys are world-space, so they already include the model root's
/// authored placement; runtime possession of a model does not move cutscene keys.
pub fn sample_camera(cutscene: &Cutscene, time: f64) -> Option<([f32; 3], [f32; 3])> {
    let (position, target) = sample_key_pairs(
        &cutscene.camera,
        time,
        |key: &CameraKey| key.time,
        |key: &CameraKey| key.easing,
        |key: &CameraKey| key.position,
        |key: &CameraKey| key.target,
        lerp3,
    )?;
    Some((vec3_to_f32(position), vec3_to_f32(target)))
}

/// Sample the presentation override for one target root. The override replaces
/// the runtime pose only for rendering/summary purposes; the engine never writes
/// it into RuntimePose, so user movement survives a cutscene. Controlled roots
/// are filtered by the engine before this is consulted.
pub fn sample_track(cutscene: &Cutscene, target: &str, time: f64) -> Option<([f32; 3], f32)> {
    let track = cutscene
        .tracks
        .iter()
        .find(|track| track.target == target)?;
    let (offset, heading) = sample_entity_keys(track, time)?;
    Some((vec3_to_f32(offset), heading as f32))
}

fn sample_entity_keys(track: &EntityTrack, time: f64) -> Option<([f64; 3], f64)> {
    let (offset, heading) = sample_key_pairs(
        &track.keys,
        time,
        |key: &EntityKey| key.time,
        |key: &EntityKey| key.easing,
        |key: &EntityKey| key.offset,
        |key: &EntityKey| [key.heading_deg, 0.0, 0.0],
        lerp_heading3,
    )?;
    Some((offset, heading[0]))
}

/// Shortest signed angular interpolation for authored heading keys, matching the
/// renderer/snapshot convention degrees-around-+Y. The signed delta is the literal
/// wrapped formula `((b-a+180) mod 360) - 180` (rem_euclid also handles negative
/// inputs): 350° -> 10° therefore moves +20° through 0°, not -340°. The result is
/// not re-normalized at the segment level, so an interior sample may read 360°
/// (equivalent to 0°) while the final/held key stays its authored value (10°).
fn lerp_heading3(a: [f64; 3], b: [f64; 3], t: f64) -> [f64; 3] {
    let delta = ((b[0] - a[0] + 180.0).rem_euclid(360.0)) - 180.0;
    [a[0] + delta * t, 0.0, 0.0]
}

/// Shared interpolation over any key list with time, easing, and two vec3-valued
/// payloads. Keeping one implementation prevents camera and entity tracks from
/// subtly disagreeing about hold semantics or easing.
fn sample_key_pairs<K: Clone>(
    keys: &[K],
    time: f64,
    key_time: impl Fn(&K) -> f64,
    key_easing: impl Fn(&K) -> CameraEasing,
    first_value: impl Fn(&K) -> [f64; 3],
    second_value: impl Fn(&K) -> [f64; 3],
    // Camera vectors use generic lerp3; entity headings use shortest-arc lerp.
    second_interpolate: impl Fn([f64; 3], [f64; 3], f64) -> [f64; 3],
) -> Option<([f64; 3], [f64; 3])> {
    let first = keys.first()?;
    if !time.is_finite() || time <= key_time(first) {
        return Some((first_value(first), second_value(first)));
    }
    let last = keys.last()?;
    if time >= key_time(last) {
        return Some((first_value(last), second_value(last)));
    }

    // partition_point returns the first key strictly after `time`; the segment
    // start is exactly one position before it (times are validated increasing).
    let next_index = keys.partition_point(|key| key_time(key) <= time);
    let start = keys.get(next_index.saturating_sub(1))?;
    let end = keys.get(next_index)?;
    let start_time = key_time(start);
    let end_time = key_time(end);
    let span = end_time - start_time;
    if !span.is_finite() || span <= 0.0 {
        return Some((first_value(end), second_value(end)));
    }
    let raw = ((time - start_time) / span).clamp(0.0, 1.0);
    let eased = key_easing(start).apply(raw);
    Some((
        lerp3(first_value(start), first_value(end), eased),
        second_interpolate(second_value(start), second_value(end), eased),
    ))
}

fn lerp3(a: [f64; 3], b: [f64; 3], t: f64) -> [f64; 3] {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

fn vec3_to_f32(value: [f64; 3]) -> [f32; 3] {
    [value[0] as f32, value[1] as f32, value[2] as f32]
}
