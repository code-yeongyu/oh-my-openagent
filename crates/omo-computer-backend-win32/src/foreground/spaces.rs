//! Which virtual desktop is the current one, and which window leads back to one.

use omo_computer_core::backend::foreground::Origin;

use super::desk::{Desk, Place, Window};

/// A Windows virtual desktop spans every monitor, so an [`Origin`] has this one entry.
pub const ALL_DISPLAYS: &str = "all";

/// The window that brings the desired state back: still the same process's, and on a desktop
/// the user did not leave.
pub(super) fn way_back(desk: &mut impl Desk, desired: &Origin) -> Option<Window> {
    let window = Window::parse(desired.front_window.as_deref()?)?;
    if desk.owner(window) != desired.key_pid {
        return None;
    }
    match desk.place(window) {
        Place::Here(_) => Some(window),
        Place::Elsewhere(id) => (desired.spaces.get(ALL_DISPLAYS) == Some(&id)).then_some(window),
        Place::Unknown => None,
    }
}

/// Windows tells the desktop of a window, not the current desktop, so any window that is on the
/// current one names it. `None` when none does.
pub(super) fn current_desktop(desk: &mut impl Desk) -> Option<String> {
    let front = desk.front();
    let named = |desk: &mut _, window| match Desk::place(desk, window) {
        Place::Here(id) => id,
        Place::Elsewhere(_) | Place::Unknown => None,
    };
    front.and_then(|window| named(desk, window)).or_else(|| {
        desk.windows()
            .into_iter()
            .find_map(|window| named(desk, window))
    })
}

pub(super) fn space(desktop: String) -> (String, String) {
    (ALL_DISPLAYS.to_owned(), desktop)
}
