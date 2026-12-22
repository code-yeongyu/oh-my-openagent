//! `windows()`: every window a user could see or reach, topmost first.

use omo_computer_core::backend::{WindowFilter, WindowList};
use omo_computer_core::listing::{Placement, WindowIdentity, WindowInfo};
use omo_computer_core::untrusted::UntrustedText;
use omo_computer_safety::protected::{Os, ProtectedTable};

use super::host::TopLevel;
use crate::displays::{Monitor, PhysRect};
use crate::foreground::desk::Window;

/// The program that draws the taskbar and the desktop beside ordinary folder windows.
const SHELL: &str = "explorer.exe";

/// The filtered listing. `z` counts every listed window, so it stays the place in the stack.
/// Windows nobody sees come after all others: a point on the screen never resolves to one of
/// them while a visible window is there.
#[must_use]
pub fn list(
    windows: &[TopLevel],
    monitors: &[Monitor],
    front: Option<Window>,
    filter: &WindowFilter,
) -> WindowList {
    let (seen, unseen): (Vec<_>, Vec<_>) = windows
        .iter()
        .filter(|window| is_reachable(window))
        .partition(|window| is_on_screen(window, monitors));
    let windows = seen
        .into_iter()
        .chain(unseen)
        .zip(0..)
        .map(|(window, z)| info(window, z, monitors, front))
        .filter(|info| matches(info, filter))
        .collect();
    WindowList {
        windows,
        truncated: false,
    }
}

/// Left out: what input falls through (the lease's own border is one), what the shell hides on
/// the current desktop (a suspended app), and what has no area.
fn is_reachable(window: &TopLevel) -> bool {
    let is_hidden_here = window.cloaked && window.placement == Placement::Current;
    let has_area = window.minimized || (window.bounds.width > 0 && window.bounds.height > 0);
    !window.click_through && !is_hidden_here && has_area
}

fn is_on_screen(window: &TopLevel, monitors: &[Monitor]) -> bool {
    !window.minimized
        && !window.cloaked
        && monitors
            .iter()
            .any(|monitor| overlaps(&monitor.bounds, &window.bounds))
}

fn overlaps(a: &PhysRect, b: &PhysRect) -> bool {
    a.x < b.right() && b.x < a.right() && a.y < b.bottom() && b.y < a.bottom()
}

/// The monitor holding the window's centre, else the first.
fn monitor_of<'a>(monitors: &'a [Monitor], window: &PhysRect) -> Option<&'a Monitor> {
    let x = window.x.saturating_add(window.width / 2);
    let y = window.y.saturating_add(window.height / 2);
    monitors
        .iter()
        .find(|Monitor { bounds, .. }| {
            (bounds.x..bounds.right()).contains(&x) && (bounds.y..bounds.bottom()).contains(&y)
        })
        .or_else(|| monitors.first())
}

/// The key the protected-target table knows the window by: the shell's surfaces by their class,
/// everything else by its program.
fn app_key(window: &TopLevel) -> &str {
    let image = window.process.as_ref().map_or("", |process| &process.image);
    let surfaces = &ProtectedTable::of(Os::Windows).system_surfaces;
    let is_surface = image.eq_ignore_ascii_case(SHELL) && surfaces.contains(&window.class);
    if is_surface {
        &window.class
    } else {
        image
    }
}

fn program_name(image: &str) -> &str {
    match image.rsplit_once('.') {
        Some((name, extension)) if extension.eq_ignore_ascii_case("exe") => name,
        Some(_) | None => image,
    }
}

fn info(window: &TopLevel, z: u32, monitors: &[Monitor], front: Option<Window>) -> WindowInfo {
    let process = window.process.as_ref();
    WindowInfo {
        id: window.window.id(),
        identity: WindowIdentity {
            window_number: None,
            hwnd: Some(window.window.0.into()),
            xid: None,
            pid: window.pid,
            process_start: process.map_or(0, |process| process.start),
        },
        app: process
            .map_or("", |process| program_name(&process.image))
            .to_owned(),
        app_key: app_key(window).to_owned(),
        title: window.title.clone(),
        bounds: window.bounds.to_rect(),
        display: monitor_of(monitors, &window.bounds)
            .map(|monitor| monitor.device_name.clone())
            .unwrap_or_default(),
        focused: front == Some(window.window),
        is_on_screen: is_on_screen(window, monitors),
        space: None,
        placement: window.placement,
        in_use: false,
        minimized: window.minimized,
        elevated: window.elevated || process.is_none(),
        z,
        observation: UntrustedText,
    }
}

fn matches(window: &WindowInfo, filter: &WindowFilter) -> bool {
    let app = filter.app.as_ref().is_none_or(|app| {
        window.app.eq_ignore_ascii_case(app) || window.app_key.eq_ignore_ascii_case(app)
    });
    let title = filter
        .title
        .as_ref()
        .is_none_or(|title| window.title.contains(title.as_str()));
    app && title && filter.pid.is_none_or(|pid| window.identity.pid == pid)
}
