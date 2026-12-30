//! How the lease waits for the desktop of the window it brought to the front, and when it tries a
//! second time.

use super::desk::{Desk, Pixel, Window};
use super::entry::{SecondTry, Skipped, Steps, Tried, TryEnd};
use super::lease::{overtaken, Lease, Take, FRONT_MS};
use super::spaces::current_desktop;

/// When into the switch budget the desktop is still not current, one retry is made. A switch
/// attempted within 250 to 500 ms of the previous desktop switch was dropped: the window got the
/// front and its desktop never became current. From 500 ms it landed in 11 to 12 ms. 600 leaves
/// room above that and 400 of the 1000 ms budget for the retry.
const RETRY_AT_MS: u64 = 600;
/// How long the window that got the front back keeps it before the second activation. Measured on
/// hosted x64 Windows with client-area animation on: with 20 to 200 ms in between, the desktop
/// followed 12 of 12 times. Without a pause the lease failed 3 of 3 times. Why the shell needs it is
/// not known.
const SEEN_MS: u64 = 50;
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

    /// What speaks against moving the front once more on the engine's own account: only a window that
    /// has the front without its desktop, with nobody else having done anything, leaves nothing.
    fn obstacle(&self, desk: &mut impl Desk) -> Option<Skipped> {
        if desk.front() != Some(self.to) {
            Some(Skipped::Front)
        } else if desk.pointer() != self.pointer {
            Some(Skipped::Pointer)
        } else if current_desktop(desk) != self.was {
            Some(Skipped::Desktop)
        } else if self.user_input.is_none() || desk.user_input().is_none() {
            Some(Skipped::NobodyCanTell)
        } else if !self.is_undisturbed(desk) {
            Some(Skipped::UserInput)
        } else {
            None
        }
    }

    const fn deadline(&self) -> u64 {
        self.taken_ms.saturating_add(SWITCH_MS)
    }

    /// Whether the pause and an activation still fit the budget.
    fn is_too_late(&self, desk: &mut impl Desk) -> bool {
        self.deadline().saturating_sub(desk.now_ms()) < SEEN_MS + FRONT_MS
    }

    fn since(&self, desk: &mut impl Desk) -> u64 {
        desk.now_ms().saturating_sub(self.taken_ms)
    }
}

impl Lease {
    /// Waits for the switch's desktop to be current within the switch budget that began at
    /// `taken_ms`, and tries once more if it is still not current at [`RETRY_AT_MS`]. `steps` tells
    /// what became of that.
    pub(super) fn arrive_or_retry<D: Desk>(
        &self,
        desk: &mut D,
        switch: &Switch<'_>,
        steps: &mut Steps,
    ) -> Arrival {
        let Some(desktop) = switch.desktop else {
            return Arrival::Current;
        };
        let mut current = None;
        let mut arrive_by = |desk: &mut D, at_ms: u64| {
            let wait = at_ms.saturating_sub(desk.now_ms());
            desk.wait_until(wait, |desk| {
                current = current_desktop(desk);
                current.as_deref() == Some(desktop)
            })
        };
        if arrive_by(desk, switch.taken_ms.saturating_add(RETRY_AT_MS)) {
            return Arrival::Current;
        }
        steps.second_try = self.try_again(desk, switch);
        match steps.second_try {
            SecondTry::Tried(Tried {
                end: TryEnd::Overtaken,
                ..
            }) => return Arrival::Overtaken,
            SecondTry::Skipped(Skipped::TooLittleTime)
            | SecondTry::Tried(Tried {
                hand_back_ms: Some(_),
                end: TryEnd::ActivationDenied | TryEnd::UserInput | TryEnd::TooLittleTime,
                ..
            }) => return Arrival::Still(current),
            // The desktop can still follow the first activation, or the second.
            SecondTry::NotNeeded | SecondTry::Skipped(_) | SecondTry::Tried(_) => {}
        }
        if arrive_by(desk, switch.deadline()) {
            if let SecondTry::Tried(tried) = &mut steps.second_try {
                if tried.end == TryEnd::NotSwitched {
                    tried.end = TryEnd::Switched;
                }
            }
            return Arrival::Current;
        }
        if overtaken(desk, switch.to, switch.from) {
            return Arrival::Overtaken;
        }
        Arrival::Still(current)
    }

    /// Hands the front back to the window it came from, lets the shell see it there for [`SEEN_MS`],
    /// and activates the target once more. Not if the user gave any input since the attempt began,
    /// took the front, moved the pointer or chose another desktop, nor without the time for it.
    ///
    /// The user's input goes to the window it came from while that has the front: for [`SEEN_MS`] and
    /// as long as the second activation takes, [`FRONT_MS`] at most. One given then stops the
    /// activation, unless it comes after the last look.
    fn try_again(&self, desk: &mut impl Desk, switch: &Switch<'_>) -> SecondTry {
        let Some(from) = switch.from else {
            return SecondTry::Skipped(Skipped::NoWindowBefore);
        };
        if let Some(obstacle) = switch.obstacle(desk) {
            return SecondTry::Skipped(obstacle);
        }
        if switch.is_too_late(desk) {
            return SecondTry::Skipped(Skipped::TooLittleTime);
        }
        let mut tried = Tried {
            hand_back_ms: None,
            activated_ms: None,
            end: TryEnd::HandBackDenied,
        };
        tried.end = match self.hand_back(desk, from, switch) {
            Take::Overtaken => TryEnd::Overtaken,
            Take::Denied if !switch.is_undisturbed(desk) => TryEnd::UserInput,
            Take::Denied => TryEnd::HandBackDenied,
            Take::Landed => {
                tried.hand_back_ms = Some(switch.since(desk));
                self.activate_again(desk, switch, &mut tried.activated_ms)
            }
        };
        SecondTry::Tried(tried)
    }

    fn activate_again(
        &self,
        desk: &mut impl Desk,
        switch: &Switch<'_>,
        activated_ms: &mut Option<u64>,
    ) -> TryEnd {
        if switch.is_too_late(desk) {
            return TryEnd::TooLittleTime;
        }
        desk.wait_until(SEEN_MS, |desk| !switch.is_undisturbed(desk));
        let took = self.take_if(desk, switch.to, switch.from, |desk| {
            let may = switch.is_undisturbed(desk);
            *activated_ms = may.then(|| switch.since(desk));
            may
        });
        match took {
            Take::Landed => TryEnd::NotSwitched,
            Take::Overtaken => TryEnd::Overtaken,
            Take::Denied if activated_ms.is_none() => TryEnd::UserInput,
            Take::Denied => TryEnd::ActivationDenied,
        }
    }

    /// Gives the front back to the window on the desktop that stayed current. Left in front on its
    /// own desktop, the other one would take the user's input unseen.
    pub(super) fn turn_back(&self, desk: &mut impl Desk, switch: &Switch<'_>) {
        if let Some(from) = switch.from.filter(|_| switch.obstacle(desk).is_none()) {
            self.hand_back(desk, from, switch);
        }
    }

    /// Hands the front of the switch's window to `from`, unless the user acts first.
    fn hand_back(&self, desk: &mut impl Desk, from: Window, switch: &Switch<'_>) -> Take {
        self.take_if(desk, from, Some(switch.to), |desk| {
            switch.is_undisturbed(desk)
        })
    }
}
