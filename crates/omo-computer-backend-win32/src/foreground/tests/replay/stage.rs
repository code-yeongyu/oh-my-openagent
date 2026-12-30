//! The scripted desktop, which goes through an action list as the lease uses it.

use std::collections::VecDeque;

use crate::foreground::desk::{Desk, Pixel, Place, Screen, Window};
use crate::foreground::input::Packet;
use crate::foreground::tests::kit::{Fake, HOME, OTHER, TARGET};

/// When into an attempt the lease tries once more, and when the attempt is over.
const LATE_MS: [u64; 2] = [600, 1_000];
/// Less than an activation may take is left of the attempt from here on.
const SHORT_MS: u64 = 760;
/// How long the lease lets the shell see the window that got the front back.
const SEEN_MS: u64 = 50;
const USERS: Pixel = Pixel { x: 50, y: 60 };

struct Step {
    action: String,
    expected: String,
}

/// The scripted desktop, which goes through the action list as the lease uses it.
pub struct Stage {
    pub fake: Fake,
    steps: VecDeque<Step>,
    pub name: String,
    pub is_down: bool,
    /// Windows grants the front to nobody else then.
    is_users_input_last: bool,
    /// When the attempt's first activation landed, and how often it was late since.
    landed_ms: Option<u64>,
    /// When the lease last saw the front it asked for.
    seen_ms: u64,
    has_typed: bool,
    lates: usize,
}

impl Stage {
    pub fn new(name: &str, steps: &str) -> Self {
        let mut fake = Fake::new();
        fake.app(TARGET).desktop = Some("two");
        // The list says when a desktop changes.
        fake.switch_ms = u64::from(u32::MAX);
        let steps = steps.lines().filter_map(|line| {
            let (action, expected) = line.split_once(' ')?;
            Some(Step {
                action: action.to_owned(),
                expected: expected.to_owned(),
            })
        });
        Self {
            fake,
            steps: steps.collect(),
            name: name.to_owned(),
            is_down: false,
            is_users_input_last: false,
            landed_ms: None,
            seen_ms: 0,
            has_typed: false,
            lates: 0,
        }
    }

    pub fn next(&self) -> Option<&str> {
        self.steps.front().map(|step| step.action.as_str())
    }

    pub fn begin_attempt(&mut self) {
        (self.landed_ms, self.lates) = (None, 0);
    }

    fn seen(&self) -> String {
        let front = match self.fake.front {
            Some(HOME) => "origin",
            Some(TARGET) => "target",
            Some(OTHER) => "user",
            other => panic!("{other:?} in front"),
        };
        let desktop = if self.fake.desktop == "one" {
            "home"
        } else {
            "away"
        };
        let pointer = match self.fake.pointer {
            Some(Pixel { x: 640, y: 400 }) => "origin",
            Some(USERS) => "user",
            _ => "target",
        };
        format!("{front} {desktop} {pointer} {}", u8::from(self.is_down))
    }

    /// Takes `action` off the list if it is the next one, now that it was done.
    pub fn did(&mut self, action: &str) {
        if self.next() != Some(action) {
            return;
        }
        let step = self.steps.pop_front().expect("a step");
        let left = self.steps.len();
        assert_eq!(
            self.seen(),
            step.expected,
            "{}: {action}, {left} steps before the end",
            self.name
        );
    }

    /// What the user and the shell do before the lease's next step.
    pub fn others_act(&mut self) {
        while let Some(action) = self.next().map(str::to_owned) {
            match action.as_str() {
                "userBringsUp" => {
                    self.fake.front = Some(OTHER);
                    self.is_users_input_last = true;
                }
                "userTypes" => {
                    self.fake.types();
                    self.has_typed = true;
                    self.is_users_input_last = true;
                }
                "userPoints" => self.fake.pointer = Some(USERS),
                "shellChangesTheDesktop" => {
                    let is_home = self.fake.desktop == "one";
                    self.fake.desktop = if is_home { "two" } else { "one" };
                }
                "timeRunsShort" => {
                    let short = self.landed_ms.expect("an attempt") + SHORT_MS;
                    while self.fake.now_ms() < short {
                        self.fake.pause();
                    }
                }
                "desktopWasChanged"
                | "somebodyVisitsAnotherDesktop"
                | "shellSettles"
                | "shellSeesTheFront" => {}
                _ => return,
            }
            self.did(&action);
        }
    }
}

impl Desk for Stage {
    fn front(&mut self) -> Option<Window> {
        self.others_act();
        self.did("tryOnceMore");
        for action in ["checkTheFront", "seeTheFront", "goHome"] {
            if self.next() == Some(action) {
                self.did(action);
                self.seen_ms = self.fake.now_ms();
                break;
            }
        }
        self.fake.front()
    }

    fn owner(&mut self, window: Window) -> Option<u32> {
        self.fake.owner(window)
    }

    fn minimized(&mut self, window: Window) -> bool {
        self.fake.minimized(window)
    }

    fn place(&mut self, window: Window) -> Place {
        self.others_act();
        self.did("arrive");
        self.fake.place(window)
    }

    fn windows(&mut self) -> Vec<Window> {
        self.fake.windows()
    }

    /// The model has no order of windows.
    fn put_behind(&mut self, _: Window, _: Window) {}

    fn activate(&mut self, window: Window) -> bool {
        self.others_act();
        if self.is_users_input_last {
            self.fake.allows.push_front(false);
        }
        let is_granted = self.fake.activate(window);
        self.did("activate");
        let now = self.fake.now_ms();
        self.landed_ms.get_or_insert(now);
        is_granted
    }

    fn pointer(&mut self) -> Option<Pixel> {
        self.others_act();
        let pointer = self.fake.pointer();
        self.did("readThePointer");
        pointer
    }

    fn screen(&mut self) -> Screen {
        self.fake.screen()
    }

    fn shows(&mut self, pixel: Pixel) -> bool {
        self.fake.shows(pixel)
    }

    fn swapped(&mut self) -> bool {
        self.fake.swapped()
    }

    fn send(&mut self, packets: &[Packet], tag: u64) -> usize {
        self.others_act();
        if self.has_typed || self.fake.now_ms() >= self.seen_ms + SEEN_MS {
            self.did("letTheShellSee");
            self.others_act();
        }
        let taken = self.fake.send(packets, tag);
        self.is_users_input_last = false;
        for packet in packets {
            match packet {
                Packet::Blank => self.did("claim"),
                Packet::Move { .. } => self.did("movePointerBack"),
                Packet::Button { down, .. } => {
                    self.is_down = *down;
                    self.did("release");
                }
                other => panic!("the lease sent {other:?}"),
            }
        }
        taken
    }

    fn user_input(&mut self) -> Option<u64> {
        self.fake.user_input()
    }

    fn now_ms(&mut self) -> u64 {
        self.fake.now_ms()
    }

    fn pause(&mut self) {
        self.fake.pause();
        self.others_act();
        let late = LATE_MS.get(self.lates).zip(self.landed_ms);
        if late.is_some_and(|(late, landed)| self.fake.now_ms() >= landed + late) {
            self.lates += 1;
            self.did("late");
        }
    }
}
