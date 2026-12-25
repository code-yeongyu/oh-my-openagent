//! Bringing one exact window, with its Space, to the user, and proving that it arrived.

use omo_computer_core::backend::foreground::{Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::EngineCode;

use super::origin::{self, Location};
use super::restore::restore;
use super::seam::Desk;
use super::{SpaceVisits, ACTIVATION_DEADLINE_MS, UNSUPPORTED};
use crate::capture::types::CgWindow;

const USER_CHOSE: Refusal = Refusal::bare(EngineCode::UserIntervened);

/// A window and the Space it has to be seen on.
pub struct Place {
    pub window: CgWindow,
    pub at: Location,
}

/// Enters `window`. Its Space is known before anything moves, and an entry that is not proven by the
/// deadline is taken back.
///
/// A click of the user that reaches the desktop meanwhile ends the entry, unless it brought the window
/// itself: what is in front then is his choice, also when it is another window of the same application,
/// and stays. macOS does not say what a click landed on. One that landed elsewhere just before the
/// application came forward leaves him there, which costs him a click; a return would move the desktop
/// under his hand. A click the guard withheld reached no window: like any input that ends the lease it ends
/// the entry, and he goes back to where he was.
///
/// # Errors
/// `UserIntervened` when the user's click ended the entry, with the desktop left as it is;
/// `WindowNotFound`; `SpaceUnsupported` when the window's Space is unknown, may not be
/// visited, or did not come up before the user ended the lease.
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
    let since = desk.now_ms();
    let before = origin::read(desk)?;
    let hidden = before.spaces.get(&at.0) != Some(&at.1);
    match visits {
        SpaceVisits::Refused if hidden => return Err(UNSUPPORTED),
        SpaceVisits::Refused | SpaceVisits::Allowed => {}
    }
    let place = Place { window, at };
    let hopeless = |desk: &D| desk.over_by().is_some() || desk.user_clicked_since(since);
    if !proven(desk, &place) && !bring_forward(desk, &place, hopeless) {
        take_back(desk, &place, &before, since)?;
        return Err(UNSUPPORTED);
    }
    Ok(Visit {
        pid: place.window.pid,
        space: Some(place.at),
    })
}

/// Activates the window and waits until it is proven to have arrived. `false` after the deadline and
/// as soon as the wait is `hopeless`.
pub fn bring_forward<D: Desk + ?Sized>(
    desk: &mut D,
    place: &Place,
    hopeless: impl Fn(&D) -> bool,
) -> bool {
    if hopeless(desk) || !desk.activate(place.window.pid, true) {
        return false;
    }
    // An activated application keeps its own choice of key window, and accessibility lists the
    // window only once its Space shows, so the key window is settled on the way.
    let mut keyed = false;
    wait(desk, |desk| {
        if proven(desk, place) {
            return Look::Arrived;
        }
        if hopeless(desk) {
            return Look::Hopeless;
        }
        if !keyed && in_reach(desk, place) {
            keyed = desk.make_key(&place.window);
            // What came in between may have been a click this just overtook.
            if hopeless(desk) {
                return Look::Hopeless;
            }
        }
        Look::NotYet
    })
}

/// What one look at the desktop says of a wait.
pub enum Look {
    Arrived,
    NotYet,
    Hopeless,
}

/// Re-reads the desktop until the wait is decided, the activation deadline passes, or the lease the
/// user ended has to be over.
pub fn wait<D: Desk + ?Sized>(desk: &mut D, mut look: impl FnMut(&mut D) -> Look) -> bool {
    let until = desk.now_ms().saturating_add(ACTIVATION_DEADLINE_MS);
    loop {
        match look(desk) {
            Look::Arrived => return true,
            Look::Hopeless => return false,
            Look::NotYet => {}
        }
        let until = desk.over_by().map_or(until, |over| over.min(until));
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
/// Anything else in front is the user's doing and stays, and so does everything once he clicked.
fn take_back<D: Desk + ?Sized>(
    desk: &mut D,
    place: &Place,
    before: &Origin,
    since: u64,
) -> BackendResult<()> {
    let now = origin::read(desk);
    // Asked after the read, which may wait for an application.
    if desk.user_clicked_since(since) {
        return Err(USER_CHOSE);
    }
    let now = now?;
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
