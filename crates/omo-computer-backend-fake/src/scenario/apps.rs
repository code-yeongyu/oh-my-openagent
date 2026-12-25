//! Apps the fake can open by name.

use std::collections::BTreeMap;

use serde::Deserialize;

use super::{FakeAxNode, FakeWindow};

/// An installed app and what opening it shows.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FakeApp {
    pub app: String,
    /// The display name, when it is not the app key.
    #[serde(default)]
    pub name: Option<String>,
    /// The process of an app that runs without a window.
    #[serde(default)]
    pub pid: Option<u32>,
    /// The windows opening it lists. None of them takes the focus.
    #[serde(default)]
    pub windows: Vec<FakeWindow>,
    /// The accessibility tree of each of those windows.
    #[serde(default)]
    pub ax: BTreeMap<String, FakeAxNode>,
    /// Only an activating way to open it exists.
    #[serde(default)]
    pub needs_user: bool,
}
