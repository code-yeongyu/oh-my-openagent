//! The return from a lease, one component at a time. A Space comes back only with the focus: showing
//! it takes an activation, and an activation takes the keyboard from whoever has it.

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::BackendResult;

use super::enter::{bring_forward, wait, Look, Place};
use super::origin::{self, Location};
use super::seam::{patience, Desk};

/// Writes the components of `desired` that differ from `observed` and that nobody changed since,
/// then reads the desktop back.
///
/// # Errors
/// `SpaceUnsupported` when the desktop cannot be read.
pub fn restore<D: Desk + ?Sized>(
    desk: &mut D,
    observed: &Origin,
    desired: &Origin,
) -> BackendResult<Origin> {
    let now = origin::read(desk)?;
    let focus = |o: &Origin| (o.front_window.clone(), o.key_pid);
    if focus(&now) == focus(observed) && focus(desired) != focus(observed) {
        let due = desired
            .spaces
            .iter()
            .filter(|(display, space)| {
                let seen = observed.spaces.get(*display);
                seen != Some(space) && now.spaces.get(*display) == seen
            })
            .map(|(display, space)| (display.clone(), space.clone()))
            .collect();
        give_back(desk, &now, desired, due);
    }
    // Read again: the activations above took their time.
    if let Some(to) = desired
        .pointer
        .filter(|to| Some(*to) != observed.pointer && desk.pointer() == observed.pointer)
    {
        desk.move_pointer(to);
    }
    origin::read(desk)
}

/// What the lease took the focus from.
enum Home {
    Window(Place),
    /// The application had no window in sight.
    Windowless(u32),
    /// The window is gone; only its Space can come back.
    Closed,
}

/// `None` when the focus cannot go back without moving something the lease does not own.
fn home<D: Desk + ?Sized>(
    desk: &mut D,
    now: &Origin,
    desired: &Origin,
    due: &[Location],
) -> Option<Home> {
    let pid = desired.key_pid?;
    let Some(id) = &desired.front_window else {
        return Some(Home::Windowless(pid));
    };
    let windows = desk.windows()?;
    let Some(window) = windows.into_iter().find(|w| w.number.to_string() == *id) else {
        return Some(Home::Closed);
    };
    // Another process owns the window when the user kept the visited application in front.
    if window.pid != pid {
        return None;
    }
    let at = origin::locate(desk, window.number)?;
    // Activating the window would drag a display away from the Space the user moved it to.
    let shown = now.spaces.get(&at.0) == Some(&at.1);
    (shown || due.contains(&at)).then_some(Home::Window(Place { window, at }))
}

/// Shows every due Space, then gives the focus back. Stops as soon as someone else has the front.
/// The caller's read-back says what came of it.
fn give_back<D: Desk + ?Sized>(
    desk: &mut D,
    now: &Origin,
    desired: &Origin,
    mut due: Vec<Location>,
) {
    let Some(home) = home(desk, now, desired, &due) else {
        return;
    };
    if let Home::Window(place) = &home {
        due.retain(|space| *space != place.at);
    }
    let mut holder = now.key_pid;
    for space in due {
        let Some(place) = window_on(desk, space) else {
            continue;
        };
        if desk.front_pid() != holder {
            return;
        }
        bring_forward(desk, &place, |_| false);
        let front = desk.front_pid();
        if front == Some(place.window.pid) {
            holder = front;
        }
    }
    if desk.front_pid() != holder {
        return;
    }
    match home {
        Home::Window(place) => {
            bring_forward(desk, &place, |_| false);
        }
        Home::Windowless(pid) => {
            if desk.activate(pid, false) {
                wait(desk, |desk| {
                    if desk.front_pid() == Some(pid) {
                        Look::Arrived
                    } else {
                        Look::NotYet
                    }
                });
            }
        }
        Home::Closed => {}
    }
}

/// A window whose only Space is `space`: the first that has its application's keyboard, or else the
/// front-most.
fn window_on<D: Desk + ?Sized>(desk: &mut D, space: Location) -> Option<Place> {
    let mut windows = desk.windows()?;
    windows.retain(|w| w.layer == 0 && origin::locate(desk, w.number).as_ref() == Some(&space));
    let key = windows
        .iter()
        .position(|w| desk.key_window(w.pid, patience(desk)) == Some(w.number));
    let window = windows.into_iter().nth(key.unwrap_or(0))?;
    Some(Place { window, at: space })
}
