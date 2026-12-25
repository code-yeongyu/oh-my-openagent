//! Which windows are listed, in what order and under which app.

use omo_computer_core::backend::WindowFilter;
use omo_computer_core::listing::{Placement, WindowInfo};

use super::kit::{monitor, rect, top_level, EDITOR_PID, STARTED};
use crate::backend::host::TopLevel;
use crate::backend::listing::list;
use crate::displays::PhysRect;
use crate::foreground::desk::Window;

const LEFT: PhysRect = rect(0, 0, 1000, 1000);
const RIGHT: PhysRect = rect(1000, 0, 1000, 1000);

fn listed(windows: &[TopLevel]) -> Vec<WindowInfo> {
    let monitors = [monitor(1, LEFT), monitor(2, RIGHT)];
    list(
        windows,
        &monitors,
        Some(Window(1)),
        &WindowFilter::default(),
    )
    .windows
}

fn ids(windows: &[WindowInfo]) -> Vec<&str> {
    windows.iter().map(|window| window.id.as_str()).collect()
}

#[test]
fn a_window_carries_its_identity_app_and_monitor() {
    let on_right = TopLevel {
        bounds: rect(950, 20, 200, 100),
        ..top_level(Window(1), "Notepad.exe")
    };
    let [window]: [WindowInfo; 1] = listed(&[on_right]).try_into().expect("one window");
    assert_eq!((window.id.as_str(), window.identity.hwnd), ("1", Some(1)));
    assert_eq!(
        (window.identity.pid, window.identity.process_start),
        (EDITOR_PID, STARTED)
    );
    assert_eq!(
        (window.app.as_str(), window.app_key.as_str()),
        ("Notepad", "Notepad.exe")
    );
    assert_eq!(window.display, r"\\.\DISPLAY2");
    assert!(window.focused && window.is_on_screen && !window.elevated);
    assert_eq!(window.placement, Placement::Current);
}

#[test]
fn what_input_falls_through_and_what_the_shell_hides_is_left_out() {
    let base = top_level(Window(1), "a.exe");
    let windows = [
        TopLevel {
            window: Window(2),
            click_through: true,
            ..base.clone()
        },
        TopLevel {
            window: Window(3),
            cloaked: true,
            ..base.clone()
        },
        TopLevel {
            window: Window(4),
            bounds: rect(5, 5, 0, 0),
            ..base.clone()
        },
        base,
    ];
    assert_eq!(ids(&listed(&windows)), ["1"]);
}

#[test]
fn windows_nobody_sees_are_listed_below_every_window_on_screen() {
    let base = top_level(Window(1), "a.exe");
    let elsewhere = |window, placement| TopLevel {
        window: Window(window),
        cloaked: true,
        placement,
        ..base.clone()
    };
    let minimized = TopLevel {
        window: Window(4),
        bounds: rect(-32_000, -32_000, 0, 0),
        minimized: true,
        ..base.clone()
    };
    let windows = [
        elsewhere(2, Placement::Other),
        elsewhere(3, Placement::Unknown),
        minimized,
        base.clone(),
    ];
    let listed = listed(&windows);
    assert_eq!(ids(&listed), ["1", "2", "3", "4"]);
    assert_eq!(listed.iter().map(|w| w.z).collect::<Vec<_>>(), [0, 1, 2, 3]);
    let on_screen: Vec<bool> = listed.iter().map(|w| w.is_on_screen).collect();
    assert_eq!(on_screen, [true, false, false, false]);
}

/// The gate matches the shell's own surfaces by class, and only in the shell's process.
#[test]
fn a_window_beside_every_monitor_is_not_on_screen() {
    for (bounds, on_screen) in [
        (rect(100, 100, 200, 100), true),
        (rect(100, -500, 200, 100), false),
        (rect(3000, 100, 200, 100), false),
    ] {
        let window = TopLevel {
            bounds,
            ..top_level(Window(1), "a.exe")
        };
        assert_eq!(listed(&[window])[0].is_on_screen, on_screen, "{bounds:?}");
    }
}

#[test]
fn the_shells_surfaces_go_by_class_and_an_unreadable_process_is_out_of_reach() {
    let shell = |image| TopLevel {
        class: "Shell_TrayWnd".to_owned(),
        ..top_level(Window(1), image)
    };
    assert_eq!(listed(&[shell("explorer.exe")])[0].app_key, "Shell_TrayWnd");
    assert_eq!(listed(&[shell("other.exe")])[0].app_key, "other.exe");
    let folder = top_level(Window(1), "explorer.exe");
    assert_eq!(listed(&[folder])[0].app_key, "explorer.exe");
    let unreadable = TopLevel {
        process: None,
        ..top_level(Window(1), "")
    };
    let hidden = &listed(&[unreadable])[0];
    assert!(hidden.elevated, "never mistaken for a window in reach");
    assert_eq!(
        (hidden.app_key.as_str(), hidden.identity.process_start),
        ("", 0)
    );
}

#[test]
fn a_filter_keeps_the_place_in_the_stack() {
    let titled = |window, image, title: &str| TopLevel {
        title: title.to_owned(),
        ..top_level(Window(window), image)
    };
    let windows = [titled(1, "a.exe", "One"), titled(2, "B.exe", "Two")];
    let find = |filter: WindowFilter| list(&windows, &[monitor(1, LEFT)], None, &filter).windows;
    for app in ["b", "b.exe"] {
        let found = find(WindowFilter {
            app: Some(app.to_owned()),
            ..WindowFilter::default()
        });
        assert_eq!((ids(&found), found[0].z), (vec!["2"], 1), "{app}");
    }
    let by_title = find(WindowFilter {
        title: Some("On".to_owned()),
        ..WindowFilter::default()
    });
    assert_eq!(ids(&by_title), ["1"]);
    let by_pid = find(WindowFilter {
        pid: Some(EDITOR_PID + 1),
        ..WindowFilter::default()
    });
    assert!(by_pid.is_empty());
}
