//! How the lease waits for the desktop of the window it brought to the front, and when it tries a
//! second time.

use super::desk::{Desk, Pixel, Window};
use super::lease::{current_desktop, overtaken, Lease, Take, FRONT_MS};

/// When into the switch budget the desktop is still not current, one retry is made. A switch
/// attempted within 250 to 500 ms of the previous desktop switch was dropped: the window got the
/// front and its desktop never became current. From 500 ms it landed in 11 to 12 ms. 600 leaves
/// room above that and 400 of the 1000 ms budget for the retry.
const RETRY_AT_MS: u64 = 600;
/// How long the desktop of an activated window may take to become the current one.
const SWITCH_MS: u64 = 1_000;

/// How waiting for the target's desktop to become current ended.
pub(super) enum Arrival {
    Current,
    /// A window other than the target and the window it took the front from is in front.
    Overtaken,
    /// The desktop was not seen as current in time; the last one read, if any.
    Still(Option<String>),
}

/// One switch attempt: the window coming to the front, the window it takes the front from, the
/// desktop it is on, and what the desk was when the front landed (which starts the budget).
pub(super) struct Switch<'a> {
    pub(super) to: Window,
    pub(super) from: Option<Window>,
    pub(super) desktop: Option<&'a str>,
    pub(super) taken_ms: u64,
    pub(super) pointer: Option<Pixel>,
    pub(super) was: Option<String>,
}

impl Lease {
    /// Waits for the switch's desktop to be current within the switch budget that began at
    /// `taken_ms`. If it is still not current at [`RETRY_AT_MS`], hands the front back to the
    /// window it came from, confirms it, and activates the target once more, unless the user took
    /// the front, moved the pointer or chose another desktop. One retry only, both bounded by what
    /// is left of the budget.
    pub(super) fn arrive_or_retry(&self, desk: &mut impl Desk, switch: &Switch<'_>) -> Arrival {
        let Some(desktop) = switch.desktop else {
            return Arrival::Current;
        };
        let deadline = switch.taken_ms.saturating_add(SWITCH_MS);
        let mut current = None;
        let retry_at = switch.taken_ms.saturating_add(RETRY_AT_MS).min(deadline);
        let wait = retry_at.saturating_sub(desk.now_ms());
        let arrived = desk.wait_until(wait, |desk| {
            current = current_desktop(desk);
            current.as_deref() == Some(desktop)
        });
        if arrived {
            return Arrival::Current;
        }
        let may_retry = desk.front() == Some(switch.to)
            && desk.pointer() == switch.pointer
            && current_desktop(desk) == switch.was;
        if may_retry {
            if let Some(from) = switch.from {
                if deadline.saturating_sub(desk.now_ms()) < FRONT_MS {
                    return Arrival::Still(current);
                }
                match self.take(desk, from, Some(switch.to)) {
                    Take::Overtaken => return Arrival::Overtaken,
                    Take::Denied => {}
                    Take::Landed => {
                        if deadline.saturating_sub(desk.now_ms()) < FRONT_MS {
                            return Arrival::Still(current);
                        }
                        match self.take(desk, switch.to, Some(from)) {
                            Take::Overtaken => return Arrival::Overtaken,
                            Take::Denied => return Arrival::Still(current),
                            Take::Landed => {}
                        }
                    }
                }
            }
        }
        let wait = deadline.saturating_sub(desk.now_ms());
        let arrived = desk.wait_until(wait, |desk| {
            current = current_desktop(desk);
            current.as_deref() == Some(desktop)
        });
        if arrived {
            return Arrival::Current;
        }
        if overtaken(desk, switch.to, switch.from) {
            return Arrival::Overtaken;
        }
        Arrival::Still(current)
    }
}
