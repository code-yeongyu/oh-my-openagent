//! Sway window tree, shared by listing, accessibility and capture.
#[cfg(test)]
mod deadlines;
mod ipc;
pub mod listing;
pub use ipc::{SwayIpc, SwaySocket};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::listing::Rect as LogicalRect;
use serde::Deserialize;

pub fn tree(ipc: &dyn SwayIpc) -> BackendResult<SwayNode> {
    let failed = Refusal::bare(EngineCode::CaptureFailed);
    let data = ipc.get_tree().map_err(|_| failed.clone())?;
    serde_json::from_slice(&data).map_err(|_| failed)
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
pub(crate) struct Rect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
}

impl Rect {
    /// `0,0 1x1`-style geometry `grim -g` takes.
    #[must_use]
    pub(crate) fn grim_geometry(&self) -> String {
        format!("{},{} {}x{}", self.x, self.y, self.width, self.height)
    }

    pub(crate) fn logical(&self) -> LogicalRect {
        LogicalRect {
            x: f64::from(self.x),
            y: f64::from(self.y),
            width: f64::from(self.width.max(0)),
            height: f64::from(self.height.max(0)),
        }
    }
}

/// EWMH-style properties an XWayland leaf carries.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct WindowProperties {
    #[serde(default)]
    pub(crate) class: Option<String>,
}

/// One node of the `GET_TREE` reply; the fields the backend reads.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SwayNode {
    pub(crate) id: i64,
    #[serde(rename = "type")]
    pub(crate) node_type: String,
    #[serde(default)]
    pub(crate) name: Option<String>,
    #[serde(default)]
    pub(crate) app_id: Option<String>,
    pub(crate) shell: Option<String>,
    pub(crate) focused: bool,
    #[serde(default)]
    pub(crate) visible: Option<bool>,
    #[serde(default)]
    pub(crate) pid: Option<i64>,
    pub(crate) rect: Rect,
    pub(crate) nodes: Vec<SwayNode>,
    pub(crate) floating_nodes: Vec<SwayNode>,
    /// The X11 window id when the leaf is an XWayland client.
    #[serde(default)]
    pub(crate) window: Option<i64>,
    #[serde(default)]
    pub(crate) window_properties: Option<WindowProperties>,
}

/// One window leaf of the sway tree, with the output and workspace holding it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SwayWindow {
    pub(crate) id: String,
    pub(crate) title: String,
    /// The Wayland `app_id`, else the XWayland `WM_CLASS`.
    pub(crate) app: Option<String>,
    pub(crate) pid: Option<u32>,
    pub(crate) rect: Rect,
    pub(crate) focused: bool,
    pub(crate) visible: Option<bool>,
    pub(crate) output: Option<String>,
    pub(crate) workspace: Option<String>,
    /// The X11 window id of an XWayland leaf.
    pub(crate) xid: Option<u32>,
}

impl SwayNode {
    fn children(&self) -> impl Iterator<Item = &SwayNode> {
        self.nodes.iter().chain(self.floating_nodes.iter())
    }

    /// An xdg toplevel can be mapped without ever setting its app ID. A shell and
    /// owner distinguish it from an empty container, even on a hidden workspace.
    fn is_window(&self) -> bool {
        let native = self.shell.as_deref() == Some("xdg_shell")
            && self
                .pid
                .is_some_and(|pid| (1..=i64::from(i32::MAX)).contains(&pid));
        matches!(self.node_type.as_str(), "con" | "floating_con")
            && self.nodes.is_empty()
            && self.floating_nodes.is_empty()
            && (native || self.xid().is_some())
    }

    fn xid(&self) -> Option<u32> {
        u32::try_from(self.window?).ok().filter(|&id| id != 0)
    }

    fn collect(
        &self,
        output: Option<&str>,
        workspace: Option<&str>,
        windows: &mut Vec<SwayWindow>,
    ) {
        let (own, own_workspace) = match self.node_type.as_str() {
            "output" => (self.name.as_deref(), workspace),
            "workspace" => (output, self.name.as_deref()),
            _ => (output, workspace),
        };
        if self.is_window() {
            let xid = self.xid();
            let class = xid.and_then(|_| self.window_properties.as_ref()?.class.clone());
            windows.push(SwayWindow {
                id: self.id.to_string(),
                title: self.name.clone().unwrap_or_default(),
                app: self.app_id.clone().or(class),
                pid: self.pid.and_then(|pid| u32::try_from(pid).ok()),
                rect: self.rect,
                focused: self.focused,
                visible: self.visible,
                output: own.map(str::to_owned),
                workspace: own_workspace.map(str::to_owned),
                xid,
            });
        }
        for child in self.children() {
            child.collect(own, own_workspace, windows);
        }
    }

    /// Every window leaf, in the compositor's order; which one is focused is each leaf's own.
    #[must_use]
    pub(crate) fn windows(&self) -> Vec<SwayWindow> {
        let mut windows = Vec::new();
        self.collect(None, None, &mut windows);
        windows
    }

    /// The subtree node whose id matches, when it is a window leaf.
    #[must_use]
    pub(crate) fn find(&self, id: &str) -> Option<&SwayNode> {
        if self.id.to_string() == id {
            return self.is_window().then_some(self);
        }
        self.children().find_map(|child| child.find(id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peers::sway::TREE_JSON;
    #[test]
    fn the_tree_lists_wayland_and_xwayland_windows() {
        let tree = tree(&crate::peers::sway::FakeSwayIpc::default()).expect("tree");
        let windows = tree.windows();
        assert_eq!(windows.len(), 2);
        let notes = &windows[0];
        assert_eq!(
            (
                notes.id.as_str(),
                notes.app.as_deref(),
                notes.title.as_str()
            ),
            ("12", Some("notes"), "notes: todo.txt")
        );
        assert_eq!(
            (notes.pid, notes.focused, notes.workspace.as_deref()),
            (Some(std::process::id()), true, Some("1"))
        );
        assert_eq!(notes.xid, None, "a Wayland client carries no X11 window id");
        let floating = &windows[1];
        assert_eq!(
            (floating.id.as_str(), floating.app.as_deref(), floating.xid),
            ("15", Some("XFloat"), Some(4194304)),
            "an XWayland leaf answers its WM_CLASS as the app and its window id"
        );
        assert_eq!(
            (floating.output.as_deref(), floating.workspace.as_deref()),
            (Some("FIXTURE-1"), Some("1"))
        );
    }

    #[test]
    fn find_locates_a_window_leaf_anywhere_in_the_tree() {
        let tree = tree(&crate::peers::sway::FakeSwayIpc::default()).expect("tree");
        assert_eq!(
            tree.find("12").map(|node| node.app_id.as_deref()),
            Some(Some("notes"))
        );
        assert_eq!(tree.find("15").map(|node| node.window), Some(Some(4194304)));
        assert!(
            tree.find("11").is_none(),
            "a workspace is not a window leaf"
        );
        assert!(tree.find("1").is_none(), "nor is the root");
        assert!(tree.find("99").is_none());
    }

    #[test]
    fn incomplete_tree_is_not_a_successful_listing_without_focus() {
        use crate::peers::sway::FakeSwayIpc;
        for key in ["focused", "nodes", "floating_nodes"] {
            let mut reply: serde_json::Value = serde_json::from_str(TREE_JSON).unwrap();
            reply["nodes"][0]["nodes"][0]["nodes"][0]
                .as_object_mut()
                .unwrap()
                .remove(key);
            let ipc = FakeSwayIpc(Some(serde_json::to_vec(&reply).unwrap()));
            assert!(
                matches!(tree(&ipc), Err(error) if error.code == EngineCode::CaptureFailed),
                "{key}"
            );
        }
    }
}
