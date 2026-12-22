//! What a lease notes of the desktop, and where a window's Space is.

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::BackendResult;

use super::seam::{patience, Desk};
use super::UNSUPPORTED;
use crate::capture::types::CgWindow;

/// The desktop now.
///
/// # Errors
/// `SpaceUnsupported` when a display does not say which Space it shows: a lease could not return
/// there.
pub fn read<D: Desk + ?Sized>(desk: &mut D) -> BackendResult<Origin> {
    let displays = desk.displays().ok_or(UNSUPPORTED)?;
    let spaces = displays
        .into_iter()
        .map(|(id, display)| Some((id, display.current?.to_string())))
        .collect::<Option<_>>()
        .ok_or(UNSUPPORTED)?;
    let windows = desk.windows().ok_or(UNSUPPORTED)?;
    let key_pid = desk.front_pid();
    let front = key_pid.and_then(|pid| front_window(desk, &windows, pid));
    Ok(Origin {
        front_window: front.map(|w| w.number.to_string()),
        key_pid,
        pointer: desk.pointer(),
        spaces,
    })
}

/// The window `pid` works in: its key window, or the front-most one when accessibility names none in
/// sight. The front-most alone will not do: a full-screen window has its title bar in front of it
/// as a window of its own.
fn front_window<'a, D: Desk + ?Sized>(
    desk: &mut D,
    windows: &'a [CgWindow],
    pid: u32,
) -> Option<&'a CgWindow> {
    let key = desk.key_window(pid, patience(desk));
    let shown = || {
        windows
            .iter()
            .filter(|w| w.pid == pid && w.layer == 0 && w.on_screen)
    };
    shown()
        .find(|w| Some(w.number) == key)
        .or_else(|| shown().next())
}

/// A Space and the display it belongs to, as an [`Origin`] names them.
pub type Location = (String, String);

/// The Space that shows `number`, or the one an activation has to bring up. `None` when the Spaces
/// cannot be read, two displays claim the Space, or the window is on several hidden ones.
pub fn locate<D: Desk + ?Sized>(desk: &mut D, number: u32) -> Option<Location> {
    let members = desk.window_spaces(number)?;
    let displays = desk.displays()?;
    let showing = displays
        .iter()
        .find_map(|(id, d)| Some((id, d.current.filter(|c| members.contains(c))?)));
    let (display, space) = match (showing, members.as_slice()) {
        (Some(showing), _) => showing,
        (None, [only]) => {
            let mut owners = displays.iter().filter(|(_, d)| d.spaces.contains(only));
            let (id, _) = owners.next()?;
            if owners.next().is_some() {
                return None;
            }
            (id, *only)
        }
        (None, _) => return None,
    };
    Some((display.clone(), space.to_string()))
}
