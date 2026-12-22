//! Giving the keyboard back after a stroke: the target application's own key window first, then the
//! user's application. A focus the user or an application has moved since is theirs and stays.

use omo_computer_core::report::FocusRestoration;

use super::priming::{settled, Borrowed, CONFIRM_MS};
use super::seam::{Focus, FocusRead, KeyDesk, KeyTarget};

/// The settle between the two records that make the user's application active again.
const REKEY_SETTLE_MS: u64 = 50;

/// Whether `previous` is made key again: the engine made another application key, `previous` has
/// no focused element left, and it is still the front application (#12720).
#[must_use]
pub fn should_rekey(
    previous: u32,
    activated: Option<u32>,
    has_focused_element: bool,
    front: Option<u32>,
) -> bool {
    activated.is_some_and(|pid| pid != previous) && !has_focused_element && front == Some(previous)
}

pub(super) fn hand_back(
    desk: &mut impl KeyDesk,
    target: KeyTarget,
    borrowed: &Borrowed,
) -> FocusRestoration {
    let app = own_window(desk, target, borrowed);
    let front = front_app(desk, target, borrowed);
    [
        FocusRestoration::Failed,
        FocusRestoration::UserMovedOn,
        FocusRestoration::Restored,
    ]
    .into_iter()
    .find(|worst| [app, front].contains(worst))
    .unwrap_or(FocusRestoration::Untouched)
}

/// The key window the target's application had. With none before, none is owed.
fn own_window(desk: &mut impl KeyDesk, target: KeyTarget, borrowed: &Borrowed) -> FocusRestoration {
    let Some(previous) = borrowed.key_window else {
        return FocusRestoration::Untouched;
    };
    let FocusRead::Focus(now) = desk.focus(target.pid) else {
        return FocusRestoration::Failed;
    };
    if user_took_target(desk, target, borrowed) {
        return FocusRestoration::UserMovedOn;
    }
    if now.window == Some(previous) {
        return FocusRestoration::Restored;
    }
    if now.window != Some(target.window) {
        return FocusRestoration::UserMovedOn;
    }
    let window = KeyTarget {
        window: previous,
        ..target
    };
    let took = desk.focus_window(window)
        && focused(desk, target.pid, |focus| focus.window == Some(previous));
    reported(took)
}

/// The user brought the application or the target window forward: priming raises neither.
fn user_took_target(desk: &mut impl KeyDesk, target: KeyTarget, borrowed: &Borrowed) -> bool {
    let came_front = desk.front_pid() == Some(target.pid) && borrowed.front_pid != Some(target.pid);
    let raised = desk.top_window(target.pid) == Some(target.window)
        && borrowed.top_window != Some(target.window);
    came_front || raised
}

/// The user's application: AppKit takes its activation away when another application is made key,
/// which leaves an Electron window without a focused element.
fn front_app(desk: &mut impl KeyDesk, target: KeyTarget, borrowed: &Borrowed) -> FocusRestoration {
    let Some(front) = borrowed.front else {
        return FocusRestoration::Untouched;
    };
    // An application that does not answer is not known to have lost anything.
    let has_focus = match desk.focus(front.pid) {
        FocusRead::Focus(focus) => focus.element_window.is_some(),
        FocusRead::Unreadable => true,
    };
    if has_focus {
        return FocusRestoration::Untouched;
    }
    if !should_rekey(front.pid, Some(target.pid), has_focus, desk.front_pid()) {
        return FocusRestoration::UserMovedOn;
    }
    let window = KeyTarget {
        pid: front.pid,
        window: front.window,
    };
    if !desk.focus_record(window) {
        return FocusRestoration::Failed;
    }
    let settle = desk.now_ms() + REKEY_SETTLE_MS;
    desk.wait_focus_change(front.pid, settle);
    if desk.front_pid() != Some(front.pid) {
        return FocusRestoration::UserMovedOn;
    }
    let took = desk.key_window_records(window)
        && focused(desk, front.pid, |focus| focus.element_window.is_some());
    reported(took)
}

fn focused<D: KeyDesk>(desk: &mut D, pid: u32, wanted: impl Fn(Focus) -> bool) -> bool {
    settled(desk, pid, CONFIRM_MS, |desk| match desk.focus(pid) {
        FocusRead::Focus(focus) if wanted(focus) => Some(()),
        FocusRead::Focus(_) | FocusRead::Unreadable => None,
    })
    .is_some()
}

const fn reported(took: bool) -> FocusRestoration {
    if took {
        FocusRestoration::Restored
    } else {
        FocusRestoration::Failed
    }
}
