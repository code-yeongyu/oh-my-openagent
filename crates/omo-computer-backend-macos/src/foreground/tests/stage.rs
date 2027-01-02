//! The desktop the tests start from, and how they rearrange it.

use std::collections::BTreeMap;

use omo_computer_core::backend::foreground::{Foreground, Origin};
use omo_computer_core::listing::Rect;
use omo_computer_core::params::Point;

use super::kit::FakeDesk;
use crate::capture::placement::ManagedDisplay;
use crate::capture::types::CgWindow;
use crate::foreground::{MacForeground, SpaceVisits};

pub const D1: &str = "display-1";
pub const D2: &str = "display-2";
/// The Space of display 1 that holds the target.
pub const DESKTOP: u64 = 1;
/// The full-screen Space of display 1 the user works in.
pub const FULL_SCREEN: u64 = 9;
/// A third Space of display 1.
pub const THIRD: u64 = 5;
/// The Spaces of display 2, when there is one.
pub const SIDE: u64 = 7;
pub const SIDE_HIDDEN: u64 = 8;

/// The user's window on the full-screen Space.
pub const HOME: u32 = 90;
pub const HOME_PID: u32 = 900;
/// The title bar macOS gives a full-screen window: a window of its own, in front of it.
pub const TITLE_BAR: u32 = 91;
pub const TARGET: u32 = 10;
pub const TARGET_PID: u32 = 100;
/// The target application's other window, in front of the target and key.
pub const SIBLING: u32 = 11;
/// Another application's window on the target's Space.
pub const OTHER: u32 = 20;
pub const OTHER_PID: u32 = 200;

pub fn point(x: f64) -> Point {
    Point { x, y: 40.0 }
}

pub fn managed(id: &str, current: u64, spaces: &[u64]) -> (String, ManagedDisplay) {
    let display = ManagedDisplay {
        current: Some(current),
        spaces: spaces.to_vec(),
    };
    (id.to_owned(), display)
}

impl FakeDesk {
    /// The user works full screen on display 1; the target is on the desktop behind it.
    pub fn new() -> Self {
        let mut desk = Self {
            now: 0,
            displays: Some(vec![managed(
                D1,
                FULL_SCREEN,
                &[DESKTOP, THIRD, FULL_SCREEN],
            )]),
            windows: Vec::new(),
            members: BTreeMap::new(),
            front: Some(HOME_PID),
            key: BTreeMap::from([(HOME_PID, HOME), (TARGET_PID, SIBLING)]),
            pointer: Some(point(5.0)),
            slide: None,
            pointer_writes: 0,
            stays_put: false,
            refuses_activation: false,
            ax_lists_from_ms: 0,
            never_settles: false,
            ends_at: None,
            hung: None,
            answers_itself: Vec::new(),
            unread: None,
            script: Vec::new(),
            at_moment: None,
            clicked_at: None,
            guarded: None,
            answers_in_ms: 0,
            activations: Vec::new(),
            shown: vec![FULL_SCREEN],
        };
        desk.add(TITLE_BAR, HOME_PID, &[FULL_SCREEN]);
        desk.add(HOME, HOME_PID, &[FULL_SCREEN]);
        desk.add(SIBLING, TARGET_PID, &[DESKTOP]);
        desk.add(OTHER, OTHER_PID, &[DESKTOP]);
        desk.add(TARGET, TARGET_PID, &[DESKTOP]);
        desk
    }

    /// Adds a window behind the others.
    pub fn add(&mut self, number: u32, pid: u32, spaces: &[u64]) {
        self.members.insert(number, spaces.to_vec());
        self.windows.push(CgWindow {
            number,
            pid,
            owner: String::new(),
            title: String::new(),
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: 400.0,
                height: 300.0,
            },
            layer: 0,
            on_screen: false,
        });
    }

    pub fn window_membership(&mut self, number: u32, spaces: Option<&[u64]>) {
        match spaces {
            Some(spaces) => self.members.insert(number, spaces.to_vec()),
            None => self.members.remove(&number),
        };
    }

    pub fn close(&mut self, number: u32) {
        self.windows.retain(|w| w.number != number);
        self.members.remove(&number);
    }
}

pub fn lease(desk: FakeDesk) -> MacForeground<FakeDesk> {
    MacForeground::new(desk, SpaceVisits::Allowed)
}

/// A lease that entered the target from `desk` and clicked in it, with the origin it noted.
pub fn visiting(desk: FakeDesk) -> (MacForeground<FakeDesk>, Origin) {
    let mut lease = lease(desk);
    let origin = lease.origin().expect("origin");
    lease.enter("10").expect("entered");
    lease.desk.pointer = Some(point(60.0));
    lease.desk.activations.clear();
    (lease, origin)
}
