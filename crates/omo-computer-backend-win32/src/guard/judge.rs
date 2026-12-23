//! What happens to each hooked event, decided on the hooks' thread alone: a busy session cannot
//! hold it up. The session reads only the [`Report`].

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, GuardVerdict};

use super::event::{read, Act, Held, RawEvent};

/// How long the guard keeps withholding after the user's input ended the lease, so that what they
/// type next does not land in the lease's window. A session still busy then has lost its say.
pub const RESTORE_WITHIN: Duration = Duration::from_millis(500);

/// What the hooks' thread saw and the session has not read. No lock: neither side waits.
#[derive(Debug, Default)]
pub struct Report {
    escape: AtomicBool,
    human: AtomicBool,
    closed: AtomicBool,
}

impl Report {
    fn put(&self, signal: GuardSignal) {
        match signal {
            GuardSignal::Escape => &self.escape,
            GuardSignal::Human => &self.human,
        }
        .store(true, Ordering::SeqCst);
    }

    /// An Escape is answered before a key that came earlier.
    pub fn take(&self) -> Option<GuardSignal> {
        if self.escape.swap(false, Ordering::SeqCst) {
            return Some(GuardSignal::Escape);
        }
        self.human
            .swap(false, Ordering::SeqCst)
            .then_some(GuardSignal::Human)
    }

    /// The guard was lost or disarmed: from here on nothing is withheld.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum Fate {
    Pass,
    Withhold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Engine,
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Guarding,
    /// The user's input ended the lease; the session has not taken it down yet.
    Yielded(Instant),
    /// An Escape ended it: the user has the desktop back whatever the session is doing.
    Stopped,
}

/// One lease's judge, owned by the hooks' thread.
pub struct Judge {
    policy: GuardPolicy,
    report: Arc<Report>,
    phase: Phase,
    /// What was down when the lease began. The apps saw those presses, so they get the releases.
    held: BTreeSet<Held>,
    /// Presses no app saw: their releases are withheld too, and no other release is. A release
    /// kept from an app that saw the press would leave the key down there.
    withheld: BTreeSet<(Source, Held)>,
}

impl Judge {
    pub const fn new(policy: GuardPolicy, report: Arc<Report>) -> Self {
        Self {
            policy,
            report,
            phase: Phase::Guarding,
            held: BTreeSet::new(),
            withheld: BTreeSet::new(),
        }
    }

    pub fn hold(&mut self, down: impl IntoIterator<Item = Held>) {
        self.held.extend(down);
    }

    pub fn on_event(&mut self, raw: RawEvent, now: Instant) -> Fate {
        if self.report.is_closed() {
            return Fate::Pass;
        }
        let (act, input) = read(raw, self.policy.engine_tag);
        let verdict = self.policy.judge(input);
        let source = match verdict {
            GuardVerdict::Pass => Source::Engine,
            GuardVerdict::Discard | GuardVerdict::End(_) => Source::User,
        };
        match act {
            Act::Release(key) => self.release(source, key),
            // The restore moves the pointer back while the hooks are still in.
            Act::Move if source == Source::Engine => Fate::Pass,
            Act::Move | Act::Scroll => self.decide(verdict, now),
            Act::Press(key) => {
                let fate = self.decide(verdict, now);
                if fate == Fate::Withhold {
                    self.withheld.insert((source, key));
                } else {
                    self.withheld.remove(&(source, key));
                }
                fate
            }
        }
    }

    fn release(&mut self, source: Source, key: Held) -> Fate {
        let is_withheld = self.withheld.remove(&(source, key));
        let is_seen_by_apps = source == Source::User && self.held.remove(&key);
        if is_withheld && !is_seen_by_apps {
            Fate::Withhold
        } else {
            Fate::Pass
        }
    }

    fn decide(&mut self, verdict: GuardVerdict, now: Instant) -> Fate {
        match (verdict, self.phase) {
            (GuardVerdict::Pass, Phase::Guarding) => Fate::Pass,
            // The engine has no say on a desktop the user took back.
            (GuardVerdict::Pass, Phase::Yielded(_) | Phase::Stopped) => Fate::Withhold,
            (GuardVerdict::End(GuardSignal::Escape), Phase::Guarding | Phase::Yielded(_)) => {
                self.report.put(GuardSignal::Escape);
                self.phase = Phase::Stopped;
                Fate::Withhold
            }
            (GuardVerdict::End(GuardSignal::Human), Phase::Guarding) => {
                self.report.put(GuardSignal::Human);
                self.phase = Phase::Yielded(now);
                Fate::Withhold
            }
            (GuardVerdict::Discard, Phase::Guarding) => Fate::Withhold,
            (GuardVerdict::Discard | GuardVerdict::End(_), Phase::Yielded(at))
                if now.duration_since(at) < RESTORE_WITHIN =>
            {
                Fate::Withhold
            }
            (GuardVerdict::Discard | GuardVerdict::End(_), Phase::Yielded(_) | Phase::Stopped) => {
                Fate::Pass
            }
        }
    }
}
