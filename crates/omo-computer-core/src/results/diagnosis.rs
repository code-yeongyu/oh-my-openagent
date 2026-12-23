//! `diagnose`: the one doctor shape, model-visible here and user-visible through the doctor.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::capabilities::{ReleaseHelper, StopPathCapability};
use crate::session_state::SessionState;
use crate::untrusted::UntrustedText;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ChainRole {
    Host,
    Launcher,
    Engine,
    Helper,
}

/// One process of the spawn chain with its session context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChainLink {
    pub role: ChainRole,
    pub pid: u32,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdhash: Option<String>,
    pub session_context: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttachVia {
    Direct,
    LauncherProxy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum PermissionState {
    Granted,
    Denied,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionReport {
    pub state: PermissionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relaunch_required: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum IdentityMatch {
    Match,
    Mismatch,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SpawnPath {
    OpenA,
    Disclaim,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct IdentityReport {
    #[serde(rename = "match")]
    pub matches: IdentityMatch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<SpawnPath>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConsentAuthority {
    Host,
    FileOnly,
}

/// Why the engine has no consent it can trust. Input is refused until the host writes the file again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConsentFault {
    /// The host launched the engine without a file.
    NotHandedOver,
    /// The user has none, so there is nowhere to hand a file over or to take a lock.
    NoRuntimeDirectory,
    Missing,
    Unreadable,
    /// A symbolic link stands in its place.
    Linked,
    NotAFile,
    ForeignOwner,
    /// Its group or others have a permission on it.
    OpenToOthers,
    TooLarge,
    Malformed,
    /// It is not what the host wrote last.
    Tampered,
    /// This system has no check of the file yet.
    Unsupported,
}

/// What the engine's own computer lacks, beside the permissions and the stop key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum HostFault {
    /// Pictures of a display need it. It belongs beside the engine.
    CaptureHelperMissing,
    /// The border of a foreground lease needs it. It belongs beside the engine.
    PresenceHelperMissing,
    /// macOS answers the application itself for each of its windows. No window can be read or proven until the user logs
    /// in again.
    AxAnswersApplication,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Diagnosis {
    /// No probe failed.
    pub ok: bool,
    pub chain: Vec<ChainLink>,
    pub responsible_process: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attach_via: Option<AttachVia>,
    pub permissions: BTreeMap<String, PermissionReport>,
    pub identity: IdentityReport,
    pub consent_authority: ConsentAuthority,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consent_fault: Option<ConsentFault>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub host_faults: Vec<HostFault>,
    pub session: SessionState,
    pub lock_policy: String,
    pub stop_path: StopPathCapability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_helper: Option<ReleaseHelper>,
    pub observation: UntrustedText,
}

impl Diagnosis {
    /// What an engine can say that measured nothing of its host.
    #[must_use]
    pub fn unmeasured(session: SessionState, stop_path: StopPathCapability) -> Self {
        Self {
            ok: false,
            chain: Vec::new(),
            responsible_process: String::new(),
            attach_via: None,
            permissions: BTreeMap::new(),
            identity: IdentityReport {
                matches: IdentityMatch::Unknown,
                path: None,
            },
            consent_authority: ConsentAuthority::FileOnly,
            consent_fault: None,
            host_faults: Vec::new(),
            session,
            lock_policy: "unknown".to_owned(),
            stop_path,
            release_helper: None,
            observation: UntrustedText,
        }
    }
}
