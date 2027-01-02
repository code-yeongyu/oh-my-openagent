//! A fake window server that behaves as macOS does: a Space is shown only by activating an application with
//! a window on it, slides in over time, and a window off the shown Space is neither on screen nor in reach of
//! accessibility.

use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::time::Duration;

use omo_computer_core::params::Point;

use crate::capture::placement::ManagedDisplay;
use crate::capture::types::CgWindow;
use crate::foreground::seam::Desk;
use crate::guard::tests::kit::{self as guard_kit, press, DISABLED, LEFT_DOWN};
use crate::guard::{MacInputGuard, RETURN_WITHIN};

use super::stage::{point, D1};

const SLIDE_MS: u64 = 700;
const STILL_SLIDING_MS: u64 = 100;
const PAUSE_MS: u64 = 20;

#[derive(Clone, Debug)]
pub enum User {
    /// Clicks a window. Unless a guard withholds the click, its application comes forward and it becomes
    /// key.
    Clicks(u32),
    /// Does nothing: the application makes another of its windows key by itself.
    SeesRaised(u32),
    /// Swipes a display to another Space.
    Swipes(&'static str, u64),
    MovesPointer(f64),
    /// Does nothing: macOS turns the guard's tap off.
    SeesTheGuardLost,
    /// Does nothing: the tap's thread is gone and no event says so.
    SeesTheTapDead,
}

/// The shipped guard in front of this desktop, armed for one lease.
pub struct Guarded {
    screen: guard_kit::Desk,
    guard: MacInputGuard<guard_kit::Desk>,
}

pub struct Slide {
    from_ms: u64,
    display: String,
    space: u64,
}

/// A moment inside one look at the desktop; the last two come once the target is in reach.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moment {
    /// The entry looks for its window and has read nothing else.
    Listing,
    /// The entry read who is in front and has not changed anything.
    Origin,
    /// The Space is read, the key window is not.
    Proof,
    /// The entry decided to make its window key and has not done it.
    MakeKey,
}

/// What the window server stops saying once an application was activated.
#[derive(Clone, Copy)]
pub enum Unread {
    Displays,
    CurrentSpace,
}

pub struct FakeDesk {
    pub now: u64,
    pub displays: Option<Vec<(String, ManagedDisplay)>>,
    /// Front to back.
    pub windows: Vec<CgWindow>,
    pub members: BTreeMap<u32, Vec<u64>>,
    pub front: Option<u32>,
    pub key: BTreeMap<u32, u32>,
    pub pointer: Option<Point>,
    pub slide: Option<Slide>,
    pub pointer_writes: u32,
    /// The user turned off following an application to its Space.
    pub stays_put: bool,
    pub refuses_activation: bool,
    /// Accessibility does not list a window of the shown Space before this time.
    pub ax_lists_from_ms: u64,
    pub never_settles: bool,
    /// When the user ends the lease.
    pub ends_at: Option<u64>,
    /// The application that answers no accessibility question.
    pub hung: Option<u32>,
    /// The applications accessibility answers in place of their windows.
    pub answers_itself: Vec<u32>,
    pub unread: Option<Unread>,
    pub script: Vec<(u64, User)>,
    pub at_moment: Option<(Moment, User)>,
    /// When the user last pressed a mouse button, withheld or not.
    pub clicked_at: Option<u64>,
    pub guarded: Option<Guarded>,
    /// How long an application takes to name its key window, also past the limit it has: the whole
    /// machine is slow.
    pub answers_in_ms: u64,
    pub activations: Vec<(u32, bool)>,
    /// Every Space display 1 showed, in order.
    pub shown: Vec<u64>,
}

impl FakeDesk {
    /// Puts the shipped guard in front of the desktop.
    pub fn guard(&mut self) {
        let screen = guard_kit::Desk::new();
        let guard = screen.armed(false);
        self.guarded = Some(Guarded { screen, guard });
    }

    /// Time goes by: a Space slides on, and what is due happens.
    fn pass(&mut self, to: u64) {
        let from = self.now;
        self.now = to;
        if let Some(slide) = &self.slide {
            let elapsed = self.now - slide.from_ms;
            let (display, space) = (slide.display.clone(), slide.space);
            if elapsed >= SLIDE_MS {
                self.show(&display, space);
            }
            if elapsed >= SLIDE_MS + STILL_SLIDING_MS && !self.never_settles {
                self.slide = None;
            }
        }
        // Each at its own time, however long the step was.
        self.script.sort_by_key(|(at, _)| *at);
        while self.script.first().is_some_and(|(at, _)| *at <= to) {
            let (at, user) = self.script.remove(0);
            self.now = at.max(from);
            self.act(user);
        }
        self.now = to;
    }

    fn pid_of(&self, number: u32) -> u32 {
        let window = self.windows.iter().find(|w| w.number == number);
        window.expect("a listed window").pid
    }

    fn raise(&mut self, number: u32) {
        self.windows.sort_by_key(|w| w.number != number);
    }

    pub fn show(&mut self, display: &str, space: u64) {
        let displays = self.displays.as_mut().expect("displays");
        let (_, shown) = displays
            .iter_mut()
            .find(|(id, _)| id == display)
            .expect("a managed display");
        shown.current = Some(space);
        if display == D1 && self.shown.last() != Some(&space) {
            self.shown.push(space);
        }
    }

    pub fn act(&mut self, user: User) {
        match user {
            User::Clicks(number) => {
                self.clicked_at = Some(self.now);
                let click = press(LEFT_DOWN, 0);
                let guarded = self.guarded.as_ref();
                if guarded.is_some_and(|g| !g.screen.send(self.now, click)) {
                    return;
                }
                self.front = Some(self.pid_of(number));
                self.act(User::SeesRaised(number));
            }
            User::SeesRaised(number) => {
                self.key.insert(self.pid_of(number), number);
                self.raise(number);
            }
            User::Swipes(display, space) => {
                self.slide = None;
                self.show(display, space);
            }
            User::MovesPointer(x) => self.pointer = Some(point(x)),
            User::SeesTheGuardLost => {
                let guarded = self.guarded.as_ref().expect("a guard");
                guarded.screen.send(self.now, guard_kit::key(DISABLED, 0));
            }
            User::SeesTheTapDead => {
                let guarded = self.guarded.as_ref().expect("a guard");
                guarded.screen.stalled.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Lets the user act at `moment`, once `pid` is in front with a window in sight.
    fn reach(&mut self, moment: Moment, pid: u32) {
        let in_reach = |desk: &Self| {
            let mut own = desk.windows.iter().filter(|w| w.pid == pid);
            !desk.activations.is_empty()
                && desk.slide.is_none()
                && desk.front == Some(pid)
                && own.any(|w| desk.visible(w.number))
        };
        if self.at_moment.as_ref().is_some_and(|(at, _)| *at == moment) && in_reach(self) {
            if let Some((_, user)) = self.at_moment.take() {
                self.act(user);
            }
        }
    }

    fn visible(&self, number: u32) -> bool {
        let Some(members) = self.members.get(&number) else {
            return false;
        };
        self.displays
            .iter()
            .flatten()
            .any(|(_, d)| d.current.is_some_and(|c| members.contains(&c)))
    }

    fn follow(&mut self, number: u32) {
        if self.visible(number) || self.stays_put {
            return;
        }
        let space = self.members[&number][0];
        let owner = self.displays.iter().flatten();
        let mut owner = owner.filter(|(_, d)| d.spaces.contains(&space));
        self.slide = owner.next().map(|(display, _)| Slide {
            from_ms: self.now,
            display: display.clone(),
            space,
        });
    }
}

impl Desk for FakeDesk {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn pause(&mut self, until_ms: u64) {
        self.pass(until_ms.min(self.now + PAUSE_MS));
    }

    fn over_by(&self) -> Option<u64> {
        let ends_at = self.ends_at.filter(|at| *at <= self.now);
        let by_guard = self.guarded.as_ref().and_then(|g| {
            let ended = g.guard.view().ended_at()?.duration_since(g.screen.at(0));
            Some(u64::try_from(ended.as_millis()).expect("ms"))
        });
        let ended = ends_at.into_iter().chain(by_guard).min()?;
        Some(ended + u64::try_from(RETURN_WITHIN.as_millis()).expect("ms"))
    }

    fn user_clicked_since(&self, since_ms: u64) -> bool {
        self.clicked_at.is_some_and(|at| {
            let let_through = |g: &Guarded| {
                let view = g.guard.view();
                view.let_through(g.screen.at(at), g.screen.at(self.now))
            };
            at > since_ms && self.guarded.as_ref().is_none_or(let_through)
        })
    }

    fn windows(&mut self) -> Option<Vec<CgWindow>> {
        if matches!(self.at_moment, Some((Moment::Listing, _))) {
            if let Some((_, user)) = self.at_moment.take() {
                self.now += 1;
                self.act(user);
            }
        }
        let mut windows = self.windows.clone();
        for window in &mut windows {
            window.on_screen = self.visible(window.number);
        }
        Some(windows)
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.front
    }

    fn pointer(&mut self) -> Option<Point> {
        let is_due = matches!(self.at_moment, Some((Moment::Origin, _)));
        if is_due && self.activations.is_empty() {
            if let Some((_, user)) = self.at_moment.take() {
                self.now += 1;
                self.act(user);
            }
        }
        self.pointer
    }

    fn displays(&mut self) -> Option<Vec<(String, ManagedDisplay)>> {
        let mut displays = self.displays.clone()?;
        match self.unread.filter(|_| !self.activations.is_empty()) {
            Some(Unread::Displays) => return None,
            Some(Unread::CurrentSpace) => displays.iter_mut().for_each(|(_, d)| d.current = None),
            None => {}
        }
        Some(displays)
    }

    fn window_spaces(&mut self, number: u32) -> Option<Vec<u64>> {
        self.members.get(&number).cloned()
    }

    fn sliding(&mut self, display: &str) -> bool {
        self.slide.as_ref().is_some_and(|s| s.display == display)
    }

    fn key_window(&mut self, pid: u32, limit: Duration) -> Option<u32> {
        if self.hung == Some(pid) {
            self.now += u64::try_from(limit.as_millis()).expect("ms");
            return None;
        }
        if self.answers_itself.contains(&pid) {
            return None;
        }
        if self.answers_in_ms > 0 {
            self.pass(self.now + self.answers_in_ms);
        }
        self.reach(Moment::Proof, pid);
        self.key.get(&pid).copied()
    }

    fn answers_itself(&mut self, pid: u32, limit: Duration) -> bool {
        if self.hung == Some(pid) {
            self.now += u64::try_from(limit.as_millis()).expect("ms");
            return false;
        }
        self.answers_itself.contains(&pid)
    }

    fn activate(&mut self, pid: u32, with_windows: bool) -> bool {
        self.activations.push((pid, with_windows));
        if self.refuses_activation {
            return false;
        }
        self.front = Some(pid);
        // macOS picks the window it follows, the front-most of the application, and stays where it
        // is when one of them is in sight.
        let own = self.windows.iter().filter(|w| w.pid == pid);
        let own: Vec<u32> = own.map(|w| w.number).collect();
        if with_windows && !own.iter().any(|number| self.visible(*number)) {
            if let Some(number) = own.first() {
                self.follow(*number);
            }
        }
        true
    }

    fn make_key(&mut self, window: &CgWindow, limit: Duration) -> bool {
        if self.hung == Some(window.pid) {
            self.now += u64::try_from(limit.as_millis()).expect("ms");
            return false;
        }
        if !self.visible(window.number) || self.now < self.ax_lists_from_ms {
            return false;
        }
        self.reach(Moment::MakeKey, window.pid);
        self.key.insert(window.pid, window.number);
        self.raise(window.number);
        true
    }

    fn move_pointer(&mut self, to: Point) {
        self.pointer = Some(to);
        self.pointer_writes += 1;
    }
}
