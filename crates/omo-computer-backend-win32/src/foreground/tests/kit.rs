//! A scripted desktop: windows on virtual desktops, one front window, a pointer, and a user who
//! can act at any read.

use std::collections::{BTreeMap, VecDeque};

use omo_computer_core::backend::{InputEvent, TaggedInput};
use omo_computer_core::params::Point;

use crate::foreground::desk::{Desk, Pixel, Place, Screen, Window};
use crate::foreground::input::Packet;

use super::stack::Stack;

pub const TAG: u64 = 0x4F4D_4F31;
pub const HOME: Window = Window(100);
pub const TARGET: Window = Window(200);
/// A window of a third app, which only the user brings to the front.
pub const OTHER: Window = Window(300);
/// A dialog of the target's process.
pub const DIALOG: Window = Window(201);
pub const HOME_PID: u32 = 10;
pub const TARGET_PID: u32 = 20;
pub const SCREEN: Screen = Screen {
    left: -1920,
    top: 0,
    width: 4480,
    height: 1440,
};

pub struct App {
    pub pid: u32,
    /// `None` for a window that belongs to no desktop.
    pub desktop: Option<&'static str>,
    pub minimized: bool,
}

/// What the user does, or how a test sets the desktop up.
pub type Act = fn(&mut Fake);

pub struct Fake {
    pub apps: BTreeMap<u32, App>,
    pub front: Option<Window>,
    pub stack: Stack,
    pub desktop: &'static str,
    /// Placement reads fail.
    pub blind: bool,
    pub pointer: Option<Pixel>,
    /// The pointer cannot leave its place.
    pub clipped: bool,
    pub swapped: bool,
    /// Windows denies the foreground until the engine's own input was the last one.
    pub locked: bool,
    /// What comes to the front when the target is asked to.
    pub raises: Window,
    /// Activating the target takes the front from its window and gives it to none.
    pub stalls: bool,
    /// A window that closes as soon as it was seen in front, and leaves nothing there.
    pub vanishes: Option<Window>,
    /// How long after a desktop switch an activation gives the front but no switch.
    pub settle_ms: u64,
    /// An activation this soon after the last change of the front gives the front but no switch.
    pub unseen_ms: u64,
    front_changed_at: Option<u64>,
    /// When the last desktop switch happened on this clock; `None` before any.
    pub switched_at: Option<u64>,
    /// Milliseconds between an activation and its desktop becoming current.
    pub switch_ms: u64,
    switching: Option<(u64, &'static str)>,
    /// How many packets of the next sends Windows takes; all of them when empty.
    pub takes: VecDeque<usize>,
    /// Windows takes no input, as on the secure desktop.
    pub is_blocked: bool,
    pub sent: Vec<(Packet, u64)>,
    pub activations: Vec<Window>,
    /// The user acts right after the engine's next claim, or its next pointer move.
    pub on_claim: Option<Act>,
    pub on_move: Option<Act>,
    /// The user acts at the next pause of a wait.
    pub on_pause: Option<Act>,
    /// The user acts on this claim, counting from 1.
    pub on_claim_number: Option<(usize, Act)>,
    /// The next activations' answers; Windows accepts when empty.
    pub allows: VecDeque<bool>,
    /// How long an activation takes to reach the front; 0 is at once.
    pub front_ms: u64,
    fronting: Option<(u64, Window, Option<&'static str>)>,
    /// What the guard counted; `None` without a guard.
    pub user_input: Option<u64>,
    /// The user taps a key at every pause. The guard passes it on.
    pub is_typing: bool,
    /// How long the lease is away at every pause.
    pub pause_ms: u64,
    /// The windows that got the user's keys.
    pub typed_into: Vec<Window>,
    claims: usize,
    clock: u64,
}

impl Fake {
    pub fn new() -> Self {
        let app = |pid| App {
            pid,
            desktop: Some("one"),
            minimized: false,
        };
        Self {
            apps: BTreeMap::from([
                (HOME.0, app(HOME_PID)),
                (TARGET.0, app(TARGET_PID)),
                (DIALOG.0, app(TARGET_PID)),
                (OTHER.0, app(30)),
            ]),
            front: Some(HOME),
            stack: Stack(vec![HOME, TARGET, DIALOG, OTHER]),
            desktop: "one",
            blind: false,
            pointer: Some(Pixel { x: 640, y: 400 }),
            clipped: false,
            swapped: false,
            locked: true,
            raises: TARGET,
            stalls: false,
            vanishes: None,
            settle_ms: 0,
            unseen_ms: 0,
            front_changed_at: None,
            switched_at: None,
            switch_ms: 40,
            switching: None,
            takes: VecDeque::new(),
            is_blocked: false,
            sent: Vec::new(),
            activations: Vec::new(),
            on_claim: None,
            on_move: None,
            on_pause: None,
            on_claim_number: None,
            allows: VecDeque::new(),
            front_ms: 0,
            fronting: None,
            user_input: Some(0),
            is_typing: false,
            pause_ms: 10,
            typed_into: Vec::new(),
            claims: 0,
            clock: 0,
        }
    }

    pub fn app(&mut self, window: Window) -> &mut App {
        self.apps.get_mut(&window.0).expect("a scripted window")
    }

    /// The user acts on a claim from here on, counting from 1.
    pub fn on_later_claim(&mut self, number: usize, act: Act) {
        self.on_claim_number = Some((self.claims + number, act));
    }

    /// The user taps a key.
    pub fn types(&mut self) {
        self.user_input = self.user_input.map(|count| count + 2);
        self.typed_into.extend(self.front);
    }

    pub fn packets(&self) -> Vec<Packet> {
        self.sent.iter().map(|(packet, _)| *packet).collect()
    }

    /// The pixel Windows puts an absolute move on.
    fn landing(x: i32, y: i32) -> Pixel {
        let on = |at: i32, start: i32, size: i32| {
            start + i32::try_from(i64::from(at) * i64::from(size) / 65_536).expect("on screen")
        };
        Pixel {
            x: on(x, SCREEN.left, SCREEN.width),
            y: on(y, SCREEN.top, SCREEN.height),
        }
    }
}

impl Desk for Fake {
    fn front(&mut self) -> Option<Window> {
        let seen = self.front;
        if seen.is_some() && seen == self.vanishes {
            self.front = None;
        }
        seen
    }

    fn owner(&mut self, window: Window) -> Option<u32> {
        self.apps.get(&window.0).map(|app| app.pid)
    }

    fn minimized(&mut self, window: Window) -> bool {
        self.app(window).minimized
    }

    fn place(&mut self, window: Window) -> Place {
        match self.apps.get(&window.0) {
            _ if self.blind => Place::Unknown,
            None => Place::Unknown,
            Some(app) => match app.desktop {
                Some(id) if id != self.desktop => Place::Elsewhere(id.to_owned()),
                bound => Place::Here(bound.map(str::to_owned)),
            },
        }
    }

    fn windows(&mut self) -> Vec<Window> {
        self.stack.0.clone()
    }

    fn put_behind(&mut self, window: Window, above: Window) {
        self.stack.put_behind(window, above);
    }

    fn activate(&mut self, window: Window) -> bool {
        self.activations.push(window);
        if self.allows.pop_front() == Some(false) {
            return false;
        }
        if self.locked && self.sent.last().is_none_or(|(_, tag)| *tag != TAG) {
            return false;
        }
        if self.stalls && window == TARGET {
            self.front = None;
            return true;
        }
        let raised = if window == TARGET {
            self.raises
        } else {
            window
        };
        let desktop = self.app(raised).desktop.filter(|id| *id != self.desktop);
        let allowed = desktop.filter(|_| {
            !self
                .switched_at
                .is_some_and(|at| self.clock < at.saturating_add(self.settle_ms))
                && !self
                    .front_changed_at
                    .is_some_and(|at| self.clock < at.saturating_add(self.unseen_ms))
        });
        if self.front_ms == 0 {
            self.stack.raise(raised);
            self.front = Some(raised);
            self.front_changed_at = Some(self.clock);
            if let Some(desktop) = allowed {
                self.switching = Some((self.clock + self.switch_ms, desktop));
            }
        } else {
            self.fronting = Some((self.clock + self.front_ms, raised, allowed));
        }
        true
    }

    fn pointer(&mut self) -> Option<Pixel> {
        self.pointer
    }

    fn screen(&mut self) -> Screen {
        SCREEN
    }

    /// The left monitor is 1080 high beside a 1440 one, so there is a gap below it.
    fn shows(&mut self, pixel: Pixel) -> bool {
        let bottom = if pixel.x < 0 { 1080 } else { 1440 };
        (-1920..2560).contains(&pixel.x) && (0..bottom).contains(&pixel.y)
    }

    fn swapped(&mut self) -> bool {
        self.swapped
    }

    fn send(&mut self, packets: &[Packet], tag: u64) -> usize {
        if self.is_blocked {
            return 0;
        }
        let taken = self.takes.pop_front().unwrap_or(packets.len());
        for packet in &packets[..taken] {
            self.sent.push((*packet, tag));
            let act = match packet {
                Packet::Move { x, y } => {
                    if !self.clipped {
                        self.pointer = Some(Self::landing(*x, *y));
                    }
                    self.on_move.take()
                }
                Packet::Blank => {
                    self.claims += 1;
                    if self
                        .on_claim_number
                        .is_some_and(|(at, _)| at == self.claims)
                    {
                        self.on_claim_number.take().map(|(_, act)| act)
                    } else {
                        self.on_claim.take()
                    }
                }
                _ => None,
            };
            if let Some(act) = act {
                act(self);
            }
        }
        taken
    }

    fn user_input(&mut self) -> Option<u64> {
        self.user_input
    }

    fn now_ms(&mut self) -> u64 {
        self.clock
    }

    fn pause(&mut self) {
        self.clock += self.pause_ms;
        if let Some(act) = self.on_pause.take() {
            act(self);
        }
        if self.is_typing {
            self.types();
        }
        if let Some((_, window, desktop)) = self.fronting.take_if(|(at, _, _)| *at <= self.clock) {
            self.stack.raise(window);
            self.front = Some(window);
            self.front_changed_at = Some(self.clock);
            if let Some(desktop) = desktop {
                self.switching = Some((self.clock + self.switch_ms, desktop));
            }
        }
        if let Some((_, desktop)) = self.switching.take_if(|(at, _)| *at <= self.clock) {
            self.desktop = desktop;
            self.switched_at = Some(self.clock);
        }
    }
}

pub fn tagged(event: InputEvent) -> TaggedInput {
    TaggedInput { event, tag: TAG }
}

pub fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}
