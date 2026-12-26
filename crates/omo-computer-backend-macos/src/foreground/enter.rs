//! Bringing one exact window, with its Space, to the user, and proving that it arrived.

use omo_computer_core::backend::foreground::{Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use super::origin::{self, Location};
use super::restore::restore;
use super::seam::Desk;
use super::{SpaceVisits, ACTIVATION_DEADLINE_MS, UNSUPPORTED};
use crate::capture::types::CgWindow;

/// A window and the Space it has to be seen on.
pub struct Place {
    pub window: CgWindow,
    pub at: Location,
}

/// Enters `window`. Its Space is known before anything moves, and an entry that is not proven by the
/// deadline is taken back.
///
/// # Errors
/// `WindowNotFound`; `SpaceUnsupported` when the window's Space is unknown, may not be
/// visited, or did not come up.
pub fn enter<D: Desk + ?Sized>(
    desk: &mut D,
    visits: SpaceVisits,
    window: &str,
) -> BackendResult<Visit> {
    let number: Option<u32> = window.parse().ok();
    let window = desk
        .windows()
        .ok_or(UNSUPPORTED)?
        .into_iter()
        .find(|w| Some(w.number) == number)
        .ok_or(Refusal::bare(EngineCode::WindowNotFound))?;
    let at = origin::locate(desk, window.number).ok_or(UNSUPPORTED)?;
    let before = origin::read(desk)?;
    let hidden = before.spaces.get(&at.0) != Some(&at.1);
    match visits {
        SpaceVisits::Refused if hidden => return Err(UNSUPPORTED),
        SpaceVisits::Refused | SpaceVisits::Allowed => {}
    }
    let place = Place { window, at };
    if !proven(desk, &place) && !bring_forward(desk, &place) {
        take_back(desk, &place, &before)?;
        return Err(UNSUPPORTED);
    }
    Ok(Visit {
        pid: place.window.pid,
        space: Some(place.at),
    })
}

/// Activates the window and waits until it is proven to have arrived. `false` after the deadline.
pub fn bring_forward<D: Desk + ?Sized>(desk: &mut D, place: &Place) -> bool {
    if !desk.activate(place.window.pid, true) {
        return false;
    }
    // An activated application keeps its own choice of key window, and accessibility lists the
    // window only once its Space shows, so the key window is settled on the way.
    let mut keyed = false;
    wait(desk, |desk| {
        if proven(desk, place) {
            return true;
        }
        if !keyed && in_reach(desk, place) {
            keyed = desk.make_key(&place.window);
        }
        false
    })
}

/// Re-reads the desktop until `done` or the activation deadline.
pub fn wait<D: Desk + ?Sized>(desk: &mut D, mut done: impl FnMut(&mut D) -> bool) -> bool {
    let until = desk.now_ms().saturating_add(ACTIVATION_DEADLINE_MS);
    loop {
        if done(desk) {
            return true;
        }
        if desk.now_ms() >= until {
            return false;
        }
        desk.pause(until);
    }
}

/// The application is in front and the display rests on the window's Space.
fn in_reach<D: Desk + ?Sized>(desk: &mut D, place: &Place) -> bool {
    desk.front_pid() == Some(place.window.pid) && shows(desk, &place.at)
}

/// The window in reach also has the keyboard of its application.
fn proven<D: Desk + ?Sized>(desk: &mut D, place: &Place) -> bool {
    in_reach(desk, place) && desk.key_window(place.window.pid) == Some(place.window.number)
}

/// The display shows the Space and is not still sliding to it.
fn shows<D: Desk + ?Sized>(desk: &mut D, (display, space): &Location) -> bool {
    !desk.sliding(display)
        && desk.displays().is_some_and(|displays| {
            displays
                .iter()
                .any(|(id, d)| id == display && d.current.is_some_and(|c| c.to_string() == *space))
        })
}

/// Undoes what a failed entry changed: the target's application in front and a Space of its windows
/// showing, the target's or another one macOS picked.
/// Anything else in front is the user's doing and stays.
fn take_back<D: Desk + ?Sized>(desk: &mut D, place: &Place, before: &Origin) -> BackendResult<()> {
    let now = origin::read(desk)?;
    if now.key_pid != Some(place.window.pid) {
        return Ok(());
    }
    let mut desired = now.clone();
    desired.front_window.clone_from(&before.front_window);
    desired.key_pid = before.key_pid;
    // macOS picks the window it follows, so the Space in sight may be that of a sibling window.
    let windows = desk.windows().unwrap_or_default();
    let siblings = windows.iter().filter(|w| w.pid == place.window.pid);
    let mut visited: Vec<_> = siblings
        .filter_map(|w| origin::locate(desk, w.number))
        .collect();
    visited.push(place.at.clone());
    for (display, space) in visited {
        if let Some(home) = before.spaces.get(&display) {
            if now.spaces.get(&display) == Some(&space) {
                desired.spaces.insert(display, home.clone());
            }
        }
    }
    restore(desk, &now, &desired).map(drop)
}
