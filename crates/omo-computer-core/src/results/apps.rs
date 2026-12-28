//! The reply of `apps.get`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::listing::WindowInfo;
use crate::observation::Observation;
use crate::report::ActionReport;

/// One app window the session may address, and its first state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppHandle {
    /// A target for every method that takes a window. It is checked again on each use and refuses
    /// for good once the app, the window or the permissions changed.
    pub id: String,
    pub window: WindowInfo,
    /// The turn already held this handle.
    pub reused: bool,
    /// The report of opening the app or its window, when it had none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<ActionReport>,
    pub observation: Observation,
}
