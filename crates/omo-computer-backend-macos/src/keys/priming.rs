//! Making one exact window its application's key window without raising it, and the proof that it
//! is. A record the system accepts proves nothing, so only a read of the application's own focus
//! lets a key go.

use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::intervention::TAKEOVER_WINDOW_MS;

use super::seam::{Focus, FocusRead, KeyDesk, KeyTarget};

pub(super) const UNPROVEN: Refusal =
    Refusal::new(EngineCode::BackgroundUnavailable, Reason::KeyRouteUnproven);
const USER_ACTIVE: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::UserActiveInTarget,
);
pub(super) const GONE: Refusal = Refusal::bare(EngineCode::WindowNotFound);

/// How long a move is given to show in the application's focus.
pub(super) const CONFIRM_MS: u64 = 40;
/// The same, and the settle between the two records, for an application slow to answer.
const SLOW_MS: u64 = 120;
/// The settle between the focus record and the key-window records.
const SETTLE_MS: u64 = 10;

/// One attempt to make the window key.
#[derive(Clone, Copy)]
enum Move {
    Records { settle_ms: u64, confirm_ms: u64 },
    Accessibility,
}

const MOVES: [Move; 4] = [
    Move::Records {
        settle_ms: SETTLE_MS,
        confirm_ms: CONFIRM_MS,
    },
    Move::Records {
        settle_ms: SLOW_MS,
        confirm_ms: SLOW_MS,
    },
    Move::Records {
        settle_ms: SLOW_MS,
        confirm_ms: SLOW_MS,
    },
    Move::Accessibility,
];

/// The user's application and its key window, when it had a focused element to lose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FrontFocus {
    pub pid: u32,
    pub window: u32,
}

/// The focus as it was before the first move: what the hand-back owes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Borrowed {
    /// When the priming began.
    pub since_ms: u64,
    /// The target was the key window already and no other window had the focused element: nothing
    /// is taken from its application.
    pub was_key: bool,
    /// The other window that was key in the target's application.
    pub key_window: Option<u32>,
    /// The application's front-most window.
    pub top_window: Option<u32>,
    pub front_pid: Option<u32>,
    pub front: Option<FrontFocus>,
}

/// Whether `target` is still there.
///
/// # Errors
/// `WindowNotFound` when it is gone.
pub(super) fn exists(desk: &mut impl KeyDesk, target: KeyTarget) -> BackendResult<()> {
    if desk.window_exists(target) {
        Ok(())
    } else {
        Err(GONE)
    }
}

/// Whether `target` is its application's key window and holds its focused element, read now.
///
/// # Errors
/// `WindowNotFound` when the window is gone, `BackgroundUnavailable{key_route_unproven}` when
/// another window has the focus or the application does not say.
pub(super) fn prove(desk: &mut impl KeyDesk, target: KeyTarget) -> BackendResult<()> {
    exists(desk, target)?;
    match desk.focus(target.pid) {
        FocusRead::Focus(focus) if names(focus, target.window) => Ok(()),
        FocusRead::Focus(_) | FocusRead::Unreadable => Err(UNPROVEN),
    }
}

fn names(focus: Focus, window: u32) -> bool {
    focus.window == Some(window) && focus.element_window == Some(window)
}

/// Refuses while the user works in the target's application: the window they type into is the one
/// the engine would take, or has taken, the keyboard from. An unknown front application counts.
pub(super) fn refuse_active_user(desk: &mut impl KeyDesk, target: KeyTarget) -> BackendResult<()> {
    let elsewhere = desk.front_pid().is_some_and(|front| front != target.pid);
    if elsewhere || desk.user_idle_ms() >= TAKEOVER_WINDOW_MS {
        Ok(())
    } else {
        Err(USER_ACTIVE)
    }
}

/// Makes `target` key when it is not. The focus this took is answered beside the outcome, since a
/// refused priming owes it back too; `None` when nothing was moved.
pub(super) fn prime(
    desk: &mut impl KeyDesk,
    target: KeyTarget,
) -> (BackendResult<()>, Option<Borrowed>) {
    if !desk.window_exists(target) {
        return (Err(GONE), None);
    }
    let focus = match desk.focus(target.pid) {
        FocusRead::Unreadable => return (Err(UNPROVEN), None),
        FocusRead::Focus(focus) if names(focus, target.window) => return (Ok(()), None),
        FocusRead::Focus(focus) => focus,
    };
    if let Err(refusal) = refuse_active_user(desk, target) {
        return (Err(refusal), None);
    }
    let borrowed = borrow(desk, target, focus);
    (move_key(desk, target), Some(borrowed))
}

fn borrow(desk: &mut impl KeyDesk, target: KeyTarget, focus: Focus) -> Borrowed {
    let front_pid = desk.front_pid();
    let front = front_pid.filter(|pid| *pid != target.pid).and_then(|pid| {
        let FocusRead::Focus(focus) = desk.focus(pid) else {
            return None;
        };
        let window = focus.window.filter(|_| focus.element_window.is_some())?;
        Some(FrontFocus { pid, window })
    });
    Borrowed {
        since_ms: desk.now_ms(),
        was_key: focus.window == Some(target.window) && focus.element_window.is_none(),
        key_window: focus.window.filter(|window| *window != target.window),
        top_window: desk.top_window(target.pid),
        front_pid,
        front,
    }
}

fn move_key(desk: &mut impl KeyDesk, target: KeyTarget) -> BackendResult<()> {
    for step in MOVES {
        if desk.is_interrupted() {
            break;
        }
        // A refused record may still have been delivered in part, so the read decides every time.
        let confirm_ms = match step {
            Move::Records {
                settle_ms,
                confirm_ms,
            } => {
                desk.focus_record(target);
                let settled = desk.now_ms() + settle_ms;
                desk.wait_focus_change(target.pid, settled);
                refuse_active_user(desk, target)?;
                if desk.is_interrupted() {
                    break;
                }
                desk.key_window_records(target);
                confirm_ms
            }
            Move::Accessibility => {
                desk.focus_window(target);
                CONFIRM_MS
            }
        };
        let proven = settled(desk, target.pid, confirm_ms, |desk| {
            match prove(desk, target) {
                Err(refusal) if refusal == UNPROVEN && !desk.is_interrupted() => None,
                decided => Some(decided),
            }
        });
        refuse_active_user(desk, target)?;
        if let Some(decided) = proven {
            return decided;
        }
    }
    Err(UNPROVEN)
}

/// Reads until `read` decides, again after each focus change of `pid`, for `within_ms`. The end of
/// the lease does not shorten it: a hand-back is owed then too.
pub(super) fn settled<D: KeyDesk, T>(
    desk: &mut D,
    pid: u32,
    within_ms: u64,
    mut read: impl FnMut(&mut D) -> Option<T>,
) -> Option<T> {
    let until = desk.now_ms() + within_ms;
    loop {
        if let Some(decided) = read(desk) {
            return Some(decided);
        }
        if desk.now_ms() >= until {
            return None;
        }
        desk.wait_focus_change(pid, until);
    }
}
