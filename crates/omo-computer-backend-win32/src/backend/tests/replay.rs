//! Runs of `specs/tla/computer-win32-lease-assembly.tla.ts` on the assembled backend and the real
//! guard, action by action. The test plays the session, which owns the order of the calls.
//!
//! `replay.txt` holds the action lists the checker gave, among them the counterexample of every planted
//! fault, and what the model as it is says after each action: the tag of the lease, whether the button
//! is down, whether the hooks are in, and whether the last look at the input found an Escape.
//! The end of the lease answers an Escape that no look has found.

use std::sync::mpsc::Receiver;

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};
use omo_computer_core::params::Button;

use super::kit::{assembled_with, Script, Scripted};
use crate::backend::{LeaseGuard, Win32Backend};
use crate::guard::tests::kit::{
    engine_key, guard, FakeServer, HookThread, ESCAPE, ESCAPE_UP, NEVER,
};
use crate::guard::Win32InputGuard;

const RUNS: &str = include_str!("replay.txt");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Seen {
    tag: u64,
    pressed: bool,
    hooked: bool,
    saw_escape: bool,
}

struct Stage {
    backend: Win32Backend<Scripted>,
    guard: LeaseGuard<Win32InputGuard<FakeServer>>,
    started: Receiver<HookThread>,
    script: Script,
    hooks: Option<HookThread>,
    armed_tag: u64,
    escaped: bool,
    seen: Seen,
}

impl Stage {
    fn new() -> Self {
        let (hooks, started) = guard(NEVER);
        let (backend, guard, script) = assembled_with(2, hooks);
        Self {
            backend,
            guard,
            started,
            script,
            hooks: None,
            armed_tag: 0,
            escaped: false,
            seen: Seen::default(),
        }
    }

    fn hooks(&mut self) -> &mut HookThread {
        self.hooks.as_mut().expect("hooks")
    }

    fn send(&mut self, down: bool) {
        let input = TaggedInput {
            event: InputEvent::Button {
                button: Button::Left,
                down,
            },
            tag: self.seen.tag,
        };
        self.backend
            .post_input(&input, Route::ForegroundHid)
            .expect("sends");
        let tag = self.seen.tag;
        let escaped = self.escaped;
        let is_withheld = self.hooks().withholds(engine_key(tag));
        assert_eq!(is_withheld, escaped, "the guard judged the lease's input");
    }

    fn does(&mut self, action: &str) {
        match action {
            "startCall(1)" => self.armed_tag = 1,
            "startCall(2)" => self.armed_tag = 2,
            "arm" => {
                let policy = GuardPolicy {
                    engine_tag: Some(self.armed_tag),
                    hold: false,
                };
                self.guard.arm(policy).expect("arms");
                self.hooks = Some(self.started.recv().expect("hooks"));
                self.escaped = false;
                self.seen.saw_escape = false;
                self.seen.hooked = true;
            }
            "begin" => {
                self.backend.foreground().expect("a lease");
            }
            "checkTheInput" => {
                self.seen.saw_escape = self.guard.poll() == Ok(Some(GuardSignal::Escape));
            }
            "pressTheButton" => self.send(true),
            "releaseTheButton" => self.send(false),
            "userPressesEscape" => {
                self.escaped = true;
                assert!(self.hooks().withholds(ESCAPE));
                assert!(self.hooks().withholds(ESCAPE_UP));
            }
            "letGoOfTheButton" => self.backend.foreground().expect("a lease").release_held(),
            "restore" => {
                let origin = Origin::default();
                let lease = self.backend.foreground().expect("a lease");
                lease.restore(&origin, &origin).expect("restores");
            }
            "disarm" => {
                let unread = self.escaped && !self.seen.saw_escape;
                assert_eq!(self.guard.disarm(), unread.then_some(GuardSignal::Escape));
                self.seen.hooked = self.hooks().removed.try_recv().is_err();
            }
            // Steps of the session alone.
            "checkTheSurface" | "waitIsOver" | "surfaceGoes" | "finishCall" | "lastWord"
            | "callReturns" => {}
            other => panic!("no such action: {other}"),
        }
        for line in self.script.take_log() {
            if let Some(tag) = line.strip_prefix("tag ") {
                self.seen.tag = tag.parse().expect("a tag");
            } else if line == "release" {
                self.seen.pressed = false;
            } else if line.starts_with("post ") {
                self.seen.pressed = line.contains("down: true");
            }
        }
    }
}

#[test]
fn the_assembled_lease_does_what_its_model_does() {
    let mut runs = 0;
    for run in RUNS.split("# ").skip(1) {
        let (name, steps) = run.split_once('\n').expect("a name");
        let mut stage = Stage::new();
        for (at, step) in steps.lines().filter(|line| !line.is_empty()).enumerate() {
            let mut fields = step.split(' ');
            let action = fields.next().expect("an action");
            let tag = fields.next().expect("a tag").parse().expect("a tag");
            let mut is = || fields.next() == Some("1");
            let expected = Seen {
                tag,
                pressed: is(),
                hooked: is(),
                saw_escape: is(),
            };
            stage.does(action);
            assert_eq!(stage.seen, expected, "{name}, step {}: {action}", at + 1);
        }
        runs += 1;
    }
    assert!(runs > 0, "nothing was replayed");
}
