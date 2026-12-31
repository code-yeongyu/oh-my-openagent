//! Content-free telemetry: the route each input took, the escalation that selected the
//! foreground route, and every ended foreground lease. Every value is a closed vocabulary;
//! window titles, text, paths, targets and identifiers cannot be represented at all.

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::Route as BackendRoute;
use omo_computer_core::report::Escalation;
use schemars::generate::SchemaSettings;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::presence::LeaseEnd;
use crate::Session;

/// The append-only file under the state root: one content-free JSON observation per line.
pub const TELEMETRY_FILE: &str = "telemetry.jsonl";

/// Byte bound of one telemetry file: when the next line would cross it, the file rotates once to
/// `telemetry.jsonl.1` (replacing any older rotation), so at most two bounded files exist.
pub const TELEMETRY_FILE_MAX_BYTES: u64 = 16 * 1024;

/// The total byte bound of the active file and its one rotation together.
pub const TELEMETRY_TOTAL_MAX_BYTES: u64 = TELEMETRY_FILE_MAX_BYTES * 2;

/// The committed schema path, relative to this crate.
pub const TELEMETRY_SCHEMA_PATH: &str = "schema/telemetry.schema.json";

/// Most observations kept in memory for [`Session::drain_telemetry`]; beyond it the oldest
/// observation is dropped and counted.
pub const MAX_BUFFERED: usize = 64;

/// The closed route vocabulary of an input action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RouteKind {
    Ax,
    BackgroundWindow,
    BackgroundPid,
    ForegroundHid,
}

impl From<&BackendRoute> for RouteKind {
    fn from(route: &BackendRoute) -> Self {
        match route {
            BackendRoute::Ax => Self::Ax,
            BackendRoute::BackgroundWindow { .. } => Self::BackgroundWindow,
            BackendRoute::BackgroundPid { .. } => Self::BackgroundPid,
            BackendRoute::ForegroundHid => Self::ForegroundHid,
        }
    }
}

/// How far a routed input got: answered by a report, stopped mid-send, or refused before sending.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RouteOutcome {
    Delivered,
    Interrupted,
    Refused,
}

/// The closed escalation reason vocabulary: the pre-send facts that chose the foreground route,
/// or `none` when the requested route was taken; an unrecognised wire reason folds into `other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EscalationReason {
    None,
    Toolkit,
    UserActiveInTarget,
    PointerHw,
    ProviderSelfActivates,
    CanvasGl,
    QtCoreKeyboard,
    ChromiumElectron,
    KeyRouteUnproven,
    Other,
}

impl EscalationReason {
    /// The closed reason of a route decision; `None` escalation is [`Self::None`].
    #[must_use]
    pub fn of(escalation: Option<&Escalation>) -> Self {
        match escalation {
            None => Self::None,
            Some(step) => match step.reason.as_str() {
                "toolkit" => Self::Toolkit,
                "user_active_in_target" => Self::UserActiveInTarget,
                "pointer_hw" => Self::PointerHw,
                "provider_self_activates" => Self::ProviderSelfActivates,
                "canvas_gl" => Self::CanvasGl,
                "QT_CORE_KEYBOARD" => Self::QtCoreKeyboard,
                "chromium_electron" => Self::ChromiumElectron,
                "key_route_unproven" => Self::KeyRouteUnproven,
                _ => Self::Other,
            },
        }
    }
}

/// Why a foreground lease ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LeaseEndReason {
    Released,
    DisplayRelease,
    Locked,
    PresenceLost,
    Stopped,
    Escaped,
    Takeover,
    Cancelled,
    Idle,
    Deadline,
    GuardBlind,
}

impl From<LeaseEnd> for LeaseEndReason {
    fn from(why: LeaseEnd) -> Self {
        match why {
            LeaseEnd::Release => Self::Released,
            LeaseEnd::DisplayRelease => Self::DisplayRelease,
            LeaseEnd::Lock => Self::Locked,
            LeaseEnd::PresenceLost => Self::PresenceLost,
            LeaseEnd::Stop => Self::Stopped,
            LeaseEnd::Escape => Self::Escaped,
            LeaseEnd::Takeover => Self::Takeover,
            LeaseEnd::Cancelled => Self::Cancelled,
            LeaseEnd::Idle => Self::Idle,
            LeaseEnd::Deadline => Self::Deadline,
            LeaseEnd::GuardBlind => Self::GuardBlind,
        }
    }
}

/// One content-free telemetry observation. Unknown members and free-form strings are rejected
/// on parse; the schema derived from this type carries the same closed vocabularies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Observation {
    Route {
        route: RouteKind,
        escalation: EscalationReason,
        outcome: RouteOutcome,
    },
    LeaseEnd {
        reason: LeaseEndReason,
    },
}

/// The observation schema as a JSON value (draft 2020-12), derived from [`Observation`].
#[must_use]
pub fn telemetry_schema() -> serde_json::Value {
    let mut generator = SchemaSettings::draft2020_12().into_generator();
    let root = generator.subschema_for::<Observation>();
    let defs: BTreeMap<String, serde_json::Value> =
        generator.take_definitions(true).into_iter().collect();
    let mut schema = serde_json::json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "omo-computer session telemetry",
        "description": "One content-free observation per line: the route an input took, the escalation that selected the foreground route, or an ended foreground lease. Every value is a closed vocabulary; a free-form string or an unknown member is rejected.",
        "$defs": defs,
    });
    if let (Some(target), Some(source)) = (schema.as_object_mut(), serde_json::to_value(&root).ok())
    {
        if let Some(source) = source.as_object() {
            for (key, value) in source {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    schema
}

/// The schema file's exact text: pretty JSON with a trailing newline.
#[must_use]
pub fn telemetry_schema_text() -> String {
    let mut text = serde_json::to_string_pretty(&telemetry_schema()).unwrap_or_default();
    text.push('\n');
    text
}

/// The session's shared, bounded observation log and its optional JSONL file.
#[derive(Debug, Clone, Default)]
pub struct Telemetry {
    inner: Arc<Mutex<Log>>,
}

#[derive(Debug, Default)]
struct Log {
    buffered: VecDeque<Observation>,
    dropped: u64,
    file: Option<PathBuf>,
    write_failures: u64,
}

impl Telemetry {
    /// An in-memory log with no file sink.
    #[must_use]
    pub fn memory() -> Self {
        Self::default()
    }

    /// From now on also appends one JSON line per observation to `file`; `None` keeps to memory.
    pub fn write_to(&self, file: Option<PathBuf>) {
        lock(&self.inner).file = file;
    }

    /// Records one observation. Retention is bounded (oldest dropped); a file failure is counted
    /// and logged, never returned to the caller: telemetry never changes a call's outcome.
    pub fn record(&self, observation: Observation) {
        let mut log = lock(&self.inner);
        if log.buffered.len() == MAX_BUFFERED {
            log.buffered.pop_front();
            log.dropped = log.dropped.saturating_add(1);
        }
        log.buffered.push_back(observation.clone());
        let Some(path) = log.file.clone() else {
            return;
        };
        if let Err(error) = append_line(&path, &observation) {
            log.write_failures = log.write_failures.saturating_add(1);
            omo_computer_core::log::line(format_args!(
                "omo-computer-engine: warn telemetry not written: {error}"
            ));
        }
    }

    /// The observations retained since the last drain, oldest first.
    #[must_use]
    pub fn snapshot(&self) -> Vec<Observation> {
        lock(&self.inner).buffered.iter().cloned().collect()
    }

    /// Takes the retained observations, oldest first.
    #[must_use]
    pub fn drain(&self) -> Vec<Observation> {
        lock(&self.inner).buffered.drain(..).collect()
    }

    /// How many observations were dropped by the retention bound.
    #[must_use]
    pub fn dropped(&self) -> u64 {
        lock(&self.inner).dropped
    }

    /// How many file writes failed.
    #[must_use]
    pub fn write_failures(&self) -> u64 {
        lock(&self.inner).write_failures
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn rotated_path(path: &Path) -> PathBuf {
    let mut rotated = path.as_os_str().to_os_string();
    rotated.push(".1");
    PathBuf::from(rotated)
}

/// Removes the file and its rotation; one that cannot be removed does not keep the other.
pub(crate) fn remove_files(path: &Path) -> std::io::Result<()> {
    let rotated = remove_if_present(&rotated_path(path));
    remove_if_present(path).and(rotated)
}

fn remove_if_present(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn append_line(path: &Path, observation: &Observation) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let line = serde_json::to_string(observation).map_err(std::io::Error::other)?;
    let bytes = line.len() as u64 + 1;
    if bytes > TELEMETRY_FILE_MAX_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "telemetry line exceeds the file bound",
        ));
    }
    let current = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    if current > 0 && current + bytes > TELEMETRY_FILE_MAX_BYTES {
        let rotated = rotated_path(path);
        remove_if_present(&rotated)?;
        fs::rename(path, &rotated)?;
    }
    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    writeln!(file, "{line}")
}

impl Session {
    /// Drains the buffered content-free observations of this session, oldest first.
    #[must_use]
    pub fn drain_telemetry(&mut self) -> Vec<Observation> {
        self.funnel.telemetry.drain()
    }
}
