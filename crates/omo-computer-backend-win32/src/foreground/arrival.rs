//! How the lease waits for the desktop of the window it brought to the front, and when it tries a
//! second time.

use super::desk::{Desk, Pixel, Window};
use super::lease::{overtaken, Lease, Take, FRONT_MS};
use super::spaces::current_desktop;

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
/// desktop it is on, when the front landed (which starts the budget), and what the desk was when
/// the attempt began.
pub(super) struct Switch<'a> {
    pub(super) to: Window,
    pub(super) from: Option<Window>,
    pub(super) desktop: Option<&'a str>,
    pub(super) taken_ms: u64,
    pub(super) pointer: Option<Pixel>,
    pub(super) was: Option<String>,
    pub(super) user_input: Option<u64>,
}

impl Switch<'_> {
    /// Whether the user did nothing since the attempt began. Not when nobody can tell.
    fn is_undisturbed(&self, desk: &mut impl Desk) -> bool {
        self.user_input.is_some() && desk.user_input() == self.user_input
    }

    /// Whether the window has the front, its desktop did not follow, and nobody else did anything.
    fn is_half_way(&self, desk: &mut impl Desk) -> bool {
        desk.front() == Some(self.to)
            && desk.pointer() == self.pointer
            && current_desktop(desk) == self.was
            && self.is_undisturbed(desk)
    }
}

impl Lease {
    /// Waits for the switch's desktop to be current within the switch budget that began at
    /// `taken_ms`. If it is still not current at [`RETRY_AT_MS`], hands the front back to the
    /// window it came from, confirms it, and activates the target once more, unless the user gave
    /// any input since the attempt began, took the front, moved the pointer or chose another
    /// desktop. One retry only, both bounded by what is left of the budget.
    ///
    /// The user's input goes to the window it came from while that has the front, for as long as
    /// the second activation takes, [`FRONT_MS`] at most. One given then stops the activation, unless
    /// it comes after the last look.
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
        if let Some(from) = switch.from.filter(|_| switch.is_half_way(desk)) {
            if deadline.saturating_sub(desk.now_ms()) < FRONT_MS {
                return Arrival::Still(current);
            }
            match self.take_undisturbed(desk, from, switch) {
                Take::Overtaken => return Arrival::Overtaken,
                Take::Denied => {}
                Take::Landed => {
                    if deadline.saturating_sub(desk.now_ms()) < FRONT_MS {
                        return Arrival::Still(current);
                    }
                    match self.take_undisturbed(desk, switch.to, switch) {
                        Take::Overtaken => return Arrival::Overtaken,
                        Take::Denied => return Arrival::Still(current),
                        Take::Landed => {}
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

    /// Gives the front back to the window on the desktop that stayed current. Left in front on its
    /// own desktop, the other one would take the user's input unseen.
    pub(super) fn turn_back(&self, desk: &mut impl Desk, switch: &Switch<'_>) {
        if let Some(from) = switch.from.filter(|_| switch.is_half_way(desk)) {
            self.take_undisturbed(desk, from, switch);
        }
    }

    /// Moves the front between the two windows of `switch`, unless the user acts first.
    fn take_undisturbed(&self, desk: &mut impl Desk, to: Window, switch: &Switch<'_>) -> Take {
        let other = if to == switch.to {
            switch.from
        } else {
            Some(switch.to)
        };
        self.take_if(desk, to, other, |desk| switch.is_undisturbed(desk))
    }
}
