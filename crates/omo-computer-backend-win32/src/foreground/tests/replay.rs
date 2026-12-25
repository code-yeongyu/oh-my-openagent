//! Runs of `specs/tla/computer-win32-foreground-lease.tla.ts` on the real lease, action by action.
//!
//! `replay.txt` holds the action lists the checker gave, among them counterexamples of planted faults,
//! and what the model as it is says after each action: the window in front, the current desktop, the
//! pointer, and whether the button is down. A call of the lease is several actions, so the desktop
//! takes them off the list as the lease reads and changes it, and what the user and the shell do in
//! between happens there too.

use std::collections::VecDeque;

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;

use super::kit::{point, tagged, Fake, HOME, OTHER, TAG, TARGET};
use crate::foreground::desk::{Desk, Pixel, Place, Screen, Window};
use crate::foreground::input::Packet;
use crate::foreground::lease::Lease;

const RUNS: &str = include_str!("replay.txt");
const USERS: Pixel = Pixel { x: 50, y: 60 };

struct Step {
    action: String,
    expected: String,
}

/// The scripted desktop, which goes through the action list as the lease uses it.
struct Stage {
    fake: Fake,
    steps: VecDeque<Step>,
    name: String,
    is_down: bool,
    /// Windows grants the front to nobody else then.
    is_users_input_last: bool,
}

impl Stage {
    fn new(name: &str, steps: &str) -> Self {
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
        }
    }

    fn next(&self) -> Option<&str> {
        self.steps.front().map(|step| step.action.as_str())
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
    fn did(&mut self, action: &str) {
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
    fn others_act(&mut self) {
        while let Some(action) = self.next().map(str::to_owned) {
            match action.as_str() {
                "userBringsUp" => {
                    self.fake.front = Some(OTHER);
                    self.is_users_input_last = true;
                }
                "userPoints" => self.fake.pointer = Some(USERS),
                "shellChangesTheDesktop" => {
                    let is_home = self.fake.desktop == "one";
                    self.fake.desktop = if is_home { "two" } else { "one" };
                }
                "desktopWasChanged" | "somebodyVisitsAnotherDesktop" | "shellSettles" => {}
                _ => return,
            }
            self.did(&action);
        }
    }
}

impl Desk for Stage {
    fn front(&mut self) -> Option<Window> {
        self.others_act();
        for action in ["checkTheFront", "seeTheFront", "goHome"] {
            if self.next() == Some(action) {
                self.did(action);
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

    fn activate(&mut self, window: Window) -> bool {
        self.others_act();
        let is_granted = !self.is_users_input_last && self.fake.activate(window);
        self.did("activate");
        is_granted
    }

    fn pointer(&mut self) -> Option<Pixel> {
        self.others_act();
        let pointer = self.fake.pointer();
        self.did("tryOnceMore");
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
        let taken = self.fake.send(packets, tag);
        self.is_users_input_last = false;
        for packet in packets {
            match packet {
                Packet::Blank => {
                    self.did("tryOnceMore");
                    self.did("claim");
                }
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

    fn now_ms(&mut self) -> u64 {
        self.fake.now_ms()
    }

    fn pause(&mut self) {
        self.fake.pause();
        self.others_act();
        self.did("late");
    }
}

/// What the session asks to have back: whatever is still as the lease left it.
fn wanted(original: &Origin, observed: &Origin, aimed: Option<(f64, f64)>) -> Origin {
    let mut desired = observed.clone();
    if observed.front_window == Some(TARGET.id()) {
        desired.front_window.clone_from(&original.front_window);
        desired.key_pid = original.key_pid;
        desired.spaces.clone_from(&original.spaces);
    }
    if observed.pointer == aimed.map(|(x, y)| point(x, y)) {
        desired.pointer = original.pointer;
    }
    desired
}

fn replay(stage: &mut Stage) {
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let original = lease.origin(&mut stage.fake).expect("the origin");
    let mut aimed = None;
    loop {
        stage.others_act();
        let Some(action) = stage.next().map(str::to_owned) else {
            return;
        };
        let button = |down| {
            tagged(InputEvent::Button {
                button: Button::Left,
                down,
            })
        };
        match action.as_str() {
            "begin" => {
                stage.did("begin");
                let entry = lease.enter(stage, &TARGET.id());
                stage.others_act();
                if stage.next().is_some() {
                    entry.expect("the list goes on in the target");
                }
            }
            "verify" => {
                lease.origin(&mut stage.fake).expect("the visit");
            }
            "aim" => {
                aimed = Some((300.0, 200.0));
                let to = tagged(InputEvent::PointerMove(point(300.0, 200.0)));
                lease.post(stage, &to).expect("moves");
            }
            "press" => {
                lease.post(stage, &button(true)).expect("presses");
            }
            "letGo" => {
                lease.post(stage, &button(false)).expect("lets go");
            }
            "end" => {
                stage.did("end");
                stage.others_act();
                if !stage.is_down {
                    stage.did("release");
                }
                let observed = lease.origin(&mut stage.fake).expect("the visit");
                let desired = wanted(&original, &observed, aimed);
                lease.restore(stage, &observed, &desired).expect("restores");
            }
            other => panic!("{}: nobody did {other}", stage.name),
        }
        stage.did(&action);
    }
}

#[test]
fn the_lease_does_what_its_model_does() {
    let mut runs = 0;
    for run in RUNS.split("# ").skip(1) {
        let (name, steps) = run.split_once('\n').expect("a name");
        replay(&mut Stage::new(name, steps));
        runs += 1;
    }
    assert!(runs > 0, "nothing was replayed");
}
