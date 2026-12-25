//! When a lease may take the foreground and what it gives back.
//!
//! The front window is only ever taken from the window the lease last saw there. Once the user
//! brings up another one, the lease leaves it alone.

use omo_computer_core::backend::foreground::{Origin, Visit};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::Point;

use super::desk::{Desk, Pixel, Place, Window};
use super::entry::{Entry, NoDesktop, Refused, Restored, Steps};
use super::input::Packet;

/// A Windows virtual desktop spans every monitor, so an [`Origin`] has this one entry.
pub const ALL_DISPLAYS: &str = "all";

/// How long an activation Windows accepted may take to reach the front.
const FRONT_MS: u64 = 250;
/// When into the switch budget the desktop is still not current, one retry is made. A switch
/// attempted within 250 to 500 ms of the previous desktop switch was dropped: the window got the
/// front and its desktop never became current. From 500 ms it landed in 11 to 12 ms. 600 leaves
/// room above that and 400 of the 1000 ms budget for the retry.
const RETRY_AT_MS: u64 = 600;
/// How long the desktop of an activated window may take to become the current one.
const SWITCH_MS: u64 = 1_000;

const NO_WINDOW: Refusal = Refusal::bare(EngineCode::WindowNotFound);
const DENIED: Refusal = Refusal::new(EngineCode::InputFailed, Reason::ActivationRefused);
const NO_SESSION: Refusal = Refusal::new(EngineCode::SessionInactive, Reason::SessionDeactivated);

/// How one attempt to bring a window to the front ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Take {
    Landed,
    Denied,
    /// A window that was not in front when the attempt began is there now.
    Overtaken,
}

/// How waiting for the target's desktop to become current ended.
enum Arrival {
    Current,
    /// A window other than the target and the window it took the front from is in front.
    Overtaken,
    /// The desktop was not seen as current in time; the last one read, if any.
    Still(Option<String>),
}

/// One switch attempt: the window coming to the front, the window it takes the front from, the
/// desktop it is on, and what the desk was when the front landed (which starts the budget).
struct Switch<'a> {
    to: Window,
    from: Option<Window>,
    desktop: Option<&'a str>,
    taken_ms: u64,
    pointer: Option<Pixel>,
    was: Option<String>,
}

/// The engine's side of the lease.
#[derive(Debug, Default)]
pub struct Lease {
    pub(super) tag: Option<u64>,
    /// The last point sent, and the pixel it landed on.
    pub(super) aimed: Option<(Point, Pixel)>,
    /// The keys and buttons that are down, as their releases, in press order.
    pub(super) held: Vec<Packet>,
}

impl Lease {
    /// The tag of the input the lease needs for itself. Every posted input sets it as well; a
    /// host with an input guard sets it before the first entry, or the guard sees a stranger.
    pub const fn set_tag(&mut self, tag: u64) {
        self.tag = Some(tag);
    }

    /// # Errors
    /// `SessionInactive` while the input belongs to another desktop.
    pub fn origin(&self, desk: &mut impl Desk) -> BackendResult<Origin> {
        let pointer = desk.pointer().ok_or(NO_SESSION)?;
        let front = desk.front();
        Ok(Origin {
            front_window: front.map(Window::id),
            key_pid: front.and_then(|window| desk.owner(window)),
            pointer: Some(self.point_of(pointer)),
            spaces: current_desktop(desk).map(space).into_iter().collect(),
        })
    }

    /// Brings `window` to the front. An entry that fails gives the front back.
    ///
    /// # Errors
    /// `WindowNotFound`; `InputFailed{activation_refused}` for a minimized window or a denied
    /// activation; `SpaceUnsupported` when its desktop is unknown, never became current or has
    /// no window leading back; `UserIntervened` when the user brought up another window.
    pub fn enter(&self, desk: &mut impl Desk, window: &str) -> BackendResult<Visit> {
        self.attempt(desk, window).end.map_err(Refusal::from)
    }

    /// Enters as [`Self::enter`] does, and also tells which refusal it was and how long the
    /// steps took.
    pub fn attempt(&self, desk: &mut impl Desk, window: &str) -> Entry {
        let mut steps = Steps::default();
        let end = self.go(desk, window, &mut steps);
        Entry { end, steps }
    }

    fn go(&self, desk: &mut impl Desk, window: &str, steps: &mut Steps) -> Result<Visit, Refused> {
        let window = Window::parse(window).ok_or(NO_WINDOW)?;
        let pid = desk.owner(window).ok_or(NO_WINDOW)?;
        if desk.minimized(window) {
            return Err(DENIED.into());
        }
        let before = desk.front();
        let desktop = match desk.place(window) {
            Place::Here(_) => current_desktop(desk),
            Place::Elsewhere(id) => {
                let back = before.map(|front| desk.place(front));
                if !matches!(back, Some(Place::Here(Some(_)))) {
                    return Err(Refused::NoDesktop(NoDesktop::NoWayBack));
                }
                Some(id)
            }
            Place::Unknown => return Err(Refused::NoDesktop(NoDesktop::Unknown)),
        };
        let was = current_desktop(desk);
        let pointer = desk.pointer();
        let began = desk.now_ms();
        let took = self.take(desk, window, before);
        let taken = desk.now_ms();
        steps.front_ms = Some(taken.saturating_sub(began));
        let mut took = took;
        let mut current = None;
        if took == Take::Landed {
            let switch = Switch {
                to: window,
                from: before,
                desktop: desktop.as_deref(),
                taken_ms: taken,
                pointer,
                was,
            };
            let arrival = self.arrive_or_retry(desk, &switch);
            steps.desktop_ms = Some(desk.now_ms().saturating_sub(taken));
            match arrival {
                Arrival::Current => {
                    return Ok(Visit {
                        pid,
                        space: desktop.map(space),
                    });
                }
                Arrival::Overtaken => took = Take::Overtaken,
                Arrival::Still(still) => current = still,
            }
        }
        let front = desk.front();
        let ours = front.is_some_and(|front| desk.owner(front) == Some(pid));
        // With nothing in front the activation stopped half-way, and the user has no keyboard.
        let stalled = front.is_none() && took != Take::Overtaken;
        if let Some(before) = before.filter(|_| ours || stalled) {
            self.take(desk, before, front);
        }
        Err(match took {
            Take::Landed => Refused::NoDesktop(NoDesktop::NotCurrent { current, front }),
            Take::Overtaken if !ours => Refusal::bare(EngineCode::UserIntervened).into(),
            Take::Overtaken | Take::Denied => DENIED.into(),
        })
    }

    /// Gives back what differs between the two snapshots and is still as `observed`, after
    /// releasing what the engine holds down. The read-back says what came back.
    ///
    /// # Errors
    /// `SessionInactive` while the input belongs to another desktop.
    pub fn restore(
        &mut self,
        desk: &mut impl Desk,
        observed: &Origin,
        desired: &Origin,
    ) -> BackendResult<Origin> {
        let mut steps = Steps::default();
        self.restore_with(desk, observed, desired, &mut steps)
    }

    /// Restores as [`Self::restore`] does, and also tells how long its front switch took.
    pub fn restore_attempt(
        &mut self,
        desk: &mut impl Desk,
        observed: &Origin,
        desired: &Origin,
    ) -> Restored {
        let mut steps = Steps::default();
        let end = self.restore_with(desk, observed, desired, &mut steps);
        Restored { end, steps }
    }

    fn restore_with(
        &mut self,
        desk: &mut impl Desk,
        observed: &Origin,
        desired: &Origin,
        steps: &mut Steps,
    ) -> BackendResult<Origin> {
        self.release(desk);
        // The pointer first: with focus-follows-pointer a later move would take the front again.
        if let (Some(tag), Some(to)) = (self.tag, desired.pointer) {
            let now = desk.pointer().map(|pixel| self.point_of(pixel));
            if desired.pointer != observed.pointer && now == observed.pointer {
                // A pointer that could not go back shows in the read-back.
                let _ = self.move_to(desk, to, tag);
            }
        }
        let front = desk.front();
        if desired.front_window != observed.front_window
            && front.map(Window::id) == observed.front_window
        {
            if let Some(window) = way_back(desk, desired) {
                let was = current_desktop(desk);
                let pointer = desk.pointer();
                let began = desk.now_ms();
                let took = self.take(desk, window, front);
                let taken = desk.now_ms();
                steps.front_ms = Some(taken.saturating_sub(began));
                if took == Take::Landed {
                    let switch = Switch {
                        to: window,
                        from: front,
                        desktop: desired.spaces.get(ALL_DISPLAYS).map(String::as_str),
                        taken_ms: taken,
                        pointer,
                        was,
                    };
                    // A desktop that did not come back shows in the read-back.
                    let _ = self.arrive_or_retry(desk, &switch);
                    steps.desktop_ms = Some(desk.now_ms().saturating_sub(taken));
                }
            }
        }
        self.origin(desk)
    }

    /// Waits for the switch's desktop to be current within the switch budget that began at
    /// `taken_ms`. If it is still not current at [`RETRY_AT_MS`], hands the front back to the
    /// window it came from, confirms it, and activates the target once more, unless the user took
    /// the front, moved the pointer or chose another desktop. One retry only, both bounded by what
    /// is left of the budget.
    fn arrive_or_retry(&self, desk: &mut impl Desk, switch: &Switch<'_>) -> Arrival {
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
                let left = deadline.saturating_sub(desk.now_ms());
                match self.take_within(desk, from, Some(switch.to), FRONT_MS.min(left)) {
                    Take::Overtaken => return Arrival::Overtaken,
                    Take::Denied => {}
                    Take::Landed => {
                        let left = deadline.saturating_sub(desk.now_ms());
                        match self.take_within(desk, switch.to, Some(from), FRONT_MS.min(left)) {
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

    /// Brings `to` to the front while `from`, or nothing, is there. Windows grants that to the
    /// process that made the last input, so an input that does nothing goes first.
    fn take(&self, desk: &mut impl Desk, to: Window, from: Option<Window>) -> Take {
        self.take_within(desk, to, from, FRONT_MS)
    }

    /// Brings `to` to the front while `from`, or nothing, is there, waiting at most `front_ms` for
    /// the front to land. Windows grants that to the process that made the last input, so an input
    /// that does nothing goes first.
    fn take_within(
        &self,
        desk: &mut impl Desk,
        to: Window,
        from: Option<Window>,
        front_ms: u64,
    ) -> Take {
        if desk.front() == Some(to) {
            return Take::Landed;
        }
        if let Some(tag) = self.tag {
            desk.send(&[Packet::Blank], tag);
        }
        if overtaken(desk, to, from) {
            return Take::Overtaken;
        }
        if desk.activate(to) && desk.wait_until(front_ms, |desk| desk.front() == Some(to)) {
            return Take::Landed;
        }
        if overtaken(desk, to, from) {
            Take::Overtaken
        } else {
            Take::Denied
        }
    }

    /// The session compares the pointer with the point it sent, which need not be a whole pixel.
    fn point_of(&self, pixel: Pixel) -> Point {
        match self.aimed {
            Some((point, landed)) if landed == pixel => point,
            _ => Point {
                x: f64::from(pixel.x),
                y: f64::from(pixel.y),
            },
        }
    }
}

fn overtaken(desk: &mut impl Desk, to: Window, from: Option<Window>) -> bool {
    desk.front()
        .is_some_and(|front| front != to && Some(front) != from)
}

/// The window that brings the desired state back: still the same process's, and on a desktop
/// the user did not leave.
fn way_back(desk: &mut impl Desk, desired: &Origin) -> Option<Window> {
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
fn current_desktop(desk: &mut impl Desk) -> Option<String> {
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

fn space(desktop: String) -> (String, String) {
    (ALL_DISPLAYS.to_owned(), desktop)
}
