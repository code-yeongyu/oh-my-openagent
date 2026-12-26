//! Runs of `specs/tla/computer-win32-input-guard.tla.ts` (`replay.txt`) and of
//! `computer-win32-lease-handover.tla.ts` (`handover.txt`) on the real guard, action by action.
//!
//! They hold the action lists the checker gave, among them the counterexample of every planted
//! fault, and what the model as it is says after each action: whether the hooks are in, the lease ended,
//! the report closed, an app believes the key is down, and an Escape was withheld and not told yet. In
//! `handover.txt` the key itself can be Escape, and the last is whether it ended this lease.

use std::sync::mpsc::Receiver;
use std::sync::Arc;

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};

use super::kit::{
    engine_key, guard, FakeServer, HookThread, ESCAPE, ESCAPE_UP, KEY, KEY_UP, NEVER,
};
use crate::guard::event::{Held, RawEvent};
use crate::guard::judge::{Fate, Weighed, DRAIN_WITHIN, RESTORE_WITHIN};
use crate::guard::report::Report;
use crate::guard::Win32InputGuard;

const LEASE: &str = include_str!("replay.txt");
const HANDOVER: &str = include_str!("handover.txt");

/// What the model and the guard are compared by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Seen {
    hooked: bool,
    ended: bool,
    closed: bool,
    app_down: bool,
    unread: bool,
}

/// Windows asked the hooks about it and waits. The judge settles a release as it sees it, so one that
/// waits is not judged yet.
#[derive(Clone, Copy)]
struct InFlight {
    event: RawEvent,
    weighed: Option<Weighed>,
}

impl InFlight {
    fn settle(self, thread: &mut HookThread) -> Fate {
        let now = thread.clock.now();
        match self.weighed {
            Some(weighed) => thread.judge.settle(weighed, now),
            None => thread.judge.on_event(self.event, now),
        }
    }
}

struct Stage {
    guard: Win32InputGuard<FakeServer>,
    started: Receiver<HookThread>,
    lease: Option<(HookThread, Arc<Report>)>,
    /// The hooks' thread of the lease before, and the event it had as these hooks went in.
    last: Option<(HookThread, Option<InFlight>)>,
    /// An Escape ended the lease, which gives the user's repeats more time than a key does.
    is_stopped: bool,
    is_away: bool,
    /// The key's press and its release.
    key: [RawEvent; 2],
    in_flight: Option<InFlight>,
    seen: Seen,
}

impl Stage {
    fn new() -> Self {
        let (guard, started) = guard(NEVER);
        Self {
            guard,
            started,
            lease: None,
            last: None,
            is_stopped: false,
            is_away: false,
            key: [KEY, KEY_UP],
            in_flight: None,
            seen: Seen {
                hooked: false,
                ended: true,
                closed: true,
                app_down: false,
                unread: false,
            },
        }
    }

    fn thread(&mut self) -> &mut HookThread {
        &mut self.lease.as_mut().expect("a lease").0
    }

    fn reaches_the_app(&mut self, event: RawEvent) {
        if event == self.key[0] {
            self.seen.app_down = true;
        } else if event == self.key[1] {
            self.seen.app_down = false;
        }
    }

    /// Windows asks the hooks, or hands the event on.
    fn arrives(&mut self, event: RawEvent) {
        if !self.seen.hooked || self.is_away {
            self.reaches_the_app(event);
            return;
        }
        let is_release = event == self.key[1];
        let thread = self.thread();
        let now = thread.clock.now();
        let weighed = (!is_release).then(|| thread.judge.weigh(event, now));
        self.in_flight = Some(InFlight { event, weighed });
    }

    fn settle(&mut self) {
        let in_flight = self.in_flight.take().expect("an event in flight");
        match in_flight.settle(self.thread()) {
            Fate::Pass => self.reaches_the_app(in_flight.event),
            Fate::Withhold if in_flight.event == ESCAPE && self.key[0] == ESCAPE => {
                let polled = self.guard.poll().unwrap_or(None);
                self.seen.unread |= polled == Some(GuardSignal::Escape);
            }
            Fate::Withhold if in_flight.event == ESCAPE => {
                self.seen.unread = true;
                self.is_stopped = true;
                // The model's Escape is a tap.
                assert!(self.thread().withholds(ESCAPE_UP));
            }
            Fate::Withhold => {}
        }
    }

    fn told(&mut self, signal: Option<GuardSignal>) {
        if signal == Some(GuardSignal::Escape) {
            assert!(self.seen.unread, "told twice, or of an Escape that passed");
            self.seen.unread = false;
        }
    }

    fn arm(&mut self, hold: bool) {
        let policy = GuardPolicy {
            engine_tag: Some(7),
            hold,
        };
        self.guard.arm(policy).expect("arms");
        let mut thread = self.started.recv().expect("hooks");
        let held = if self.key[0] == ESCAPE {
            Held::ESCAPE
        } else {
            Held::Key(0x50)
        };
        if self.seen.app_down {
            // What the real hooks' thread reads as it begins.
            thread.judge.hold([held]);
        }
        let now = thread.clock.now();
        thread.judge.wakes(now);
        let report = Arc::clone(&self.guard.armed.as_ref().expect("armed").report);
        let before = self.lease.replace((thread, report));
        self.last = before.map(|(thread, _)| (thread, self.in_flight.take()));
        self.is_stopped = false;
        self.is_away = false;
        self.seen.unread &= self.key[0] != ESCAPE;
        self.seen.hooked = true;
    }

    /// The hooks are out once the call that ends the lease returns, unless something drains.
    fn after_the_end(&mut self) {
        self.seen.hooked &= self.thread().removed.try_recv().is_err();
    }

    fn does(&mut self, action: &str) {
        match action {
            "arm" | "arm(true)" => self.arm(true),
            "arm(false)" => self.arm(false),
            "userPressesEscape" => self.arrives(ESCAPE),
            "theKeyIsEscape" => self.key = [ESCAPE, ESCAPE_UP],
            "userPressesTheKey" | "theKeyRepeats" => self.arrives(self.key[0]),
            "userReleasesTheKey" => self.arrives(self.key[1]),
            "enginePresses" => {
                let is_withheld = self.thread().withholds(engine_key(7));
                assert!(is_withheld || !self.seen.unread, "the engine went on");
            }
            "settle" => self.settle(),
            "threadStalls" => self.is_away = true,
            "threadComesBack" => {
                self.is_away = false;
                let thread = self.thread();
                thread.clock.pass(NEVER * 2);
                let now = thread.clock.now();
                thread.judge.wakes(now);
            }
            "windowsStopsWaiting" => {
                let in_flight = self.in_flight.take().expect("an event in flight");
                self.reaches_the_app(in_flight.event);
            }
            "timeIsOver" => {
                let is_long = self.seen.ended || self.is_stopped;
                let time = if is_long {
                    DRAIN_WITHIN
                } else {
                    RESTORE_WITHIN
                };
                self.thread().clock.pass(time);
            }
            "takenTimeIsOver" => self.thread().clock.pass(DRAIN_WITHIN),
            "oldThreadSettles" => {
                let (mut last, in_flight) = self.last.take().expect("the last hooks");
                let in_flight = in_flight.expect("an event in flight");
                if in_flight.settle(&mut last) == Fate::Pass {
                    self.reaches_the_app(in_flight.event);
                }
            }
            "oldThreadIsLost" => {
                let (mut last, in_flight) = self.last.take().expect("the last hooks");
                let in_flight = in_flight.expect("an event in flight");
                last.judge.wakes(last.clock.now() + NEVER * 2);
                self.reaches_the_app(in_flight.event);
            }
            // The thread is held up in the test's hands, so the watcher hears of its end here.
            "threadEnds" => {
                self.seen.hooked = false;
                if self.seen.ended {
                    self.thread().beats = None;
                    self.thread().wait_for_removal();
                }
            }
            "watcherCloses" => {
                let is_heard = self.seen.hooked && !self.is_away;
                let thread = self.thread();
                if is_heard {
                    thread.beats();
                } else {
                    thread.beats = None;
                }
                thread.wait_for_removal();
            }
            "watcherRemoves" => self.seen.hooked = false,
            // One call of the real guard: the second half does both.
            "pollReadsTheLoss" | "sessionLetsGo" => {}
            "pollTakes" => {
                let polled = self.guard.poll();
                self.told(polled.unwrap_or(None));
            }
            "disarm" => {
                let unread = self.guard.disarm();
                self.told(unread);
                self.after_the_end();
            }
            "drop" => {
                (self.guard, self.started) = guard(NEVER);
                self.seen.unread = false;
                if let Some((thread, report)) = self.lease.take() {
                    assert!(report.is_closed());
                    thread.wait_for_removal();
                }
                (self.seen.hooked, self.seen.ended, self.seen.closed) = (false, true, true);
            }
            other => panic!("no such action: {other}"),
        }
        if let Some((_, report)) = &self.lease {
            self.seen.closed = report.is_closed();
            self.seen.ended = report.draining().is_some();
        }
    }
}

fn replay(list: &str) {
    let mut runs = 0;
    for run in list.split("# ").skip(1) {
        let (name, steps) = run.split_once('\n').expect("a name");
        let mut stage = Stage::new();
        for (at, step) in steps.lines().filter(|line| !line.is_empty()).enumerate() {
            let mut fields = step.split(' ');
            let action = fields.next().expect("an action");
            let mut is = || fields.next() == Some("1");
            let expected = Seen {
                hooked: is(),
                ended: is(),
                closed: is(),
                app_down: is(),
                unread: is(),
            };
            stage.does(action);
            assert_eq!(stage.seen, expected, "{name}, step {}: {action}", at + 1);
        }
        runs += 1;
    }
    assert!(runs > 0, "nothing was replayed");
}

#[test]
fn the_guard_does_what_its_model_does() {
    replay(LEASE);
}

#[test]
fn a_lease_that_takes_a_drain_over_does_what_its_model_does() {
    replay(HANDOVER);
}
