//! Window identities and logical placement from sway.

use omo_computer_backend_atspi::process::process_facts;
use omo_computer_backend_atspi::{Extents, NativeWindow, WindowSource};
use omo_computer_core::backend::BackendResult;
use omo_computer_core::listing::{WindowIdentity, WindowInfo};

use omo_computer_core::untrusted::UntrustedText;

use crate::sway::{self, SwayIpc, SwayWindow};

fn info(window: &SwayWindow) -> WindowInfo {
    let process = window.pid.map(process_facts).unwrap_or_default();
    let hidden = window.visible != Some(true);
    WindowInfo {
        id: window.id.clone(),
        identity: WindowIdentity {
            window_number: None,
            hwnd: None,
            xid: window.xid,
            pid: window.pid.unwrap_or(0),
            process_start: process.start,
        },
        app: window.app.clone().unwrap_or_default(),
        app_key: window.app.clone().unwrap_or_default(),
        title: window.title.clone(),
        bounds: window.rect.logical(),
        display: window.output.clone().unwrap_or_default(),
        focused: window.focused,
        is_on_screen: !hidden,
        space: window.workspace.clone(),
        placement: Default::default(),
        in_use: false,
        minimized: hidden,
        elevated: process.elevated,
        z: 0,
        observation: UntrustedText,
    }
}

pub fn list(ipc: &dyn SwayIpc) -> BackendResult<Vec<WindowInfo>> {
    Ok(sway::tree(ipc)?.windows().iter().map(info).collect())
}

pub struct TreeWindows(pub std::sync::Arc<sway::SwaySocket>);
impl WindowSource for TreeWindows {
    fn windows(&mut self) -> Vec<NativeWindow> {
        list(self.0.as_ref())
            .unwrap_or_default()
            .into_iter()
            .map(|w| NativeWindow {
                id: w.id,
                object: None,
                app: w.app,
                pid: w.identity.pid,
                process_start: w.identity.process_start,
                title: w.title,
                focused: w.focused,
                // AT-SPI cannot reliably place a Wayland surface in root device pixels.
                bounds: Extents {
                    x: 0,
                    y: 0,
                    width: 0,
                    height: 0,
                },
                scale: 1.,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omo_computer_core::backend::{WindowFilter, WindowList};
    fn windows(ipc: &dyn SwayIpc, filter: &WindowFilter) -> BackendResult<WindowList> {
        crate::windows::Windows::new(None).list(filter, Some(ipc))
    }
    use crate::peers::sway::FakeSwayIpc;

    #[test]
    fn windows_carry_identity_the_output_and_the_listing_order() {
        let ipc = FakeSwayIpc::default();
        let list = windows(&ipc, &WindowFilter::default()).expect("windows");
        assert_eq!(list.windows.len(), 2);
        assert!(!list.truncated);
        let notes = &list.windows[0];
        assert_eq!((notes.id.as_str(), notes.z, notes.focused), ("12", 0, true));
        assert_eq!(
            notes.identity.xid, None,
            "a Wayland client has no X11 window id"
        );
        assert_eq!(notes.identity.pid, std::process::id());
        assert_ne!(notes.identity.process_start, 0);
        assert_eq!(
            (notes.app.as_str(), notes.app_key.as_str()),
            ("notes", "notes")
        );
        assert_eq!(notes.display, "FIXTURE-1");
        assert_eq!(notes.space.as_deref(), Some("1"));
        assert_eq!(notes.title, "notes: todo.txt");
        assert_eq!(
            notes.bounds,
            omo_computer_core::listing::Rect {
                x: 20.0,
                y: 56.0,
                width: 1560.0,
                height: 924.0
            },
            "the sway rect is already logical"
        );
        assert!(notes.is_on_screen && !notes.minimized && !notes.elevated);
        let floating = &list.windows[1];
        assert_eq!((floating.z, floating.identity.xid), (1, Some(4194304)));
        assert_eq!(
            floating.app_key, "XFloat",
            "an XWayland leaf answers its WM_CLASS"
        );
    }

    #[test]
    fn an_invisible_leaf_is_listed_as_minimized_and_off_screen() {
        let tree = r#"{"id":1,"name":"root","type":"root","focused":false,
            "rect":{"x":0,"y":0,"width":1280,"height":720},
            "nodes":[{"id":2,"name":"__i3","type":"workspace","focused":false,
              "rect":{"x":0,"y":0,"width":1280,"height":720},
              "nodes":[{"id":3,"name":"hidden","type":"con","shell":"xdg_shell","app_id":"notes","focused":false,
                "visible":false,"rect":{"x":0,"y":0,"width":400,"height":300},
                "nodes":[],"floating_nodes":[]}],
              "floating_nodes":[]}],"floating_nodes":[]}"#;
        let mut tree: serde_json::Value = serde_json::from_str(tree).unwrap();
        tree["nodes"][0]["nodes"][0]["pid"] = std::process::id().into();
        let ipc = FakeSwayIpc(Some(serde_json::to_vec(&tree).unwrap()));
        let list = windows(&ipc, &WindowFilter::default()).expect("windows");
        assert_eq!(
            list.windows.len(),
            1,
            "a hidden window is listed, never filtered"
        );
        let hidden = &list.windows[0];
        assert_eq!(
            (hidden.id.as_str(), hidden.space.as_deref()),
            ("3", Some("__i3"))
        );
        assert!(hidden.minimized && !hidden.is_on_screen);
        assert_eq!(
            hidden.display, "",
            "a workspace under no output names no display"
        );
    }

    #[test]
    fn windows_filter_by_app_title_and_pid() {
        let filter = |filter: WindowFilter| {
            let ipc = FakeSwayIpc::default();
            windows(&ipc, &filter)
                .expect("windows")
                .windows
                .into_iter()
                .map(|window| window.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            filter(WindowFilter {
                app: Some("NOTES".into()),
                ..WindowFilter::default()
            }),
            vec!["12".to_owned()],
            "the app filter ignores case"
        );
        assert_eq!(
            filter(WindowFilter {
                title: Some("float".into()),
                ..WindowFilter::default()
            }),
            vec!["15".to_owned()]
        );
        assert_eq!(
            filter(WindowFilter {
                pid: Some(std::process::id()),
                ..WindowFilter::default()
            }),
            vec!["12".to_owned()]
        );
        assert!(filter(WindowFilter {
            pid: Some(u32::MAX),
            ..WindowFilter::default()
        })
        .is_empty());
        assert_eq!(filter(WindowFilter::default()).len(), 2);
    }
}
