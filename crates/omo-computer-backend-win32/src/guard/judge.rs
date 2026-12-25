//! What happens to each hooked event, decided on the hooks' thread alone: a busy session cannot
//! hold it up. The session reads only the [`Report`].

mod drain;

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, GuardVerdict};

use super::event::{read, Act, Held, RawEvent};
use super::report::{Record, Report};

/// How long the guard keeps withholding after the user's input ended the lease, so that what they
/// type next does not land in the lease's window. A session still busy then has lost its say.
pub const RESTORE_WITHIN: Duration = Duration::from_millis(500);

/// How long a key or button whose press was withheld is kept from the apps after the user's Escape or
/// the end of the lease: its repeats and its release. Past it the user's input wins.
pub const DRAIN_WITHIN: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub enum Fate {
    Pass,
    Withhold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Source {
    Engine,
    User,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Guarding,
    /// The user's input ended the lease; the session has not taken it down yet.
    Yielded(Instant),
    /// An Escape ended it: the user has the desktop back whatever the session is doing.
    Stopped(Instant),
}

/// An event between being judged and being recorded. The session may end the lease in between.
#[derive(Debug, Clone, Copy)]
#[must_use]
pub(super) enum Weighed {
    Settled(Fate),
    /// Withheld for `record`, if the report still takes it; `None` passes.
    Open {
        record: Option<Record>,
        press: Option<(Source, Held)>,
    },
}

/// An event whose key is among the withheld ones already, but whose press is not recorded yet.
#[derive(Debug, Clone, Copy)]
#[must_use]
pub(super) struct Put {
    weighed: Weighed,
    /// It put the key there itself.
    is_new: bool,
}

/// One lease's judge, owned by the hooks' thread.
pub struct Judge {
    policy: GuardPolicy,
    report: Arc<Report>,
    /// The lease before this one. Its hooks went out only after these went in.
    last: Option<Arc<Report>>,
    phase: Phase,
    /// What was down when the lease began. The apps saw those presses, so they get the releases.
    held: BTreeSet<Held>,
    /// The engine's presses no app saw; the user's are in the report. Their releases are withheld
    /// too, and no other release is. One kept from an app that saw the press would leave the key
    /// down there.
    withheld: BTreeSet<Held>,
    /// How long this thread can be away with every event still waiting for it.
    lost_after: Duration,
}

impl Judge {
    pub const fn new(policy: GuardPolicy, report: Arc<Report>, lost_after: Duration) -> Self {
        Self {
            policy,
            report,
            last: None,
            phase: Phase::Guarding,
            held: BTreeSet::new(),
            withheld: BTreeSet::new(),
            lost_after,
        }
    }

    pub fn follow(&mut self, last: Option<Arc<Report>>) {
        self.last = last;
    }

    pub fn hold(&mut self, down: impl IntoIterator<Item = Held>) {
        self.held.extend(down);
    }

    /// The hooks' thread runs. Once it was away for too long, apps may have seen events it did not,
    /// and a release withheld from one that saw the press would leave the key down there. So the
    /// guard is lost from here on, before the watcher sees it and takes the hooks out.
    pub fn wakes(&mut self, now: Instant) {
        if !self.report.ran_within(self.lost_after, now) {
            self.report.lose();
        }
        self.report.runs(now);
    }

    pub fn on_event(&mut self, raw: RawEvent, now: Instant) -> Fate {
        let weighed = self.weigh(raw, now);
        self.settle(weighed, now)
    }

    pub(super) fn weigh(&mut self, raw: RawEvent, now: Instant) -> Weighed {
        self.wakes(now);
        let (act, input) = read(raw, self.policy.engine_tag);
        let is_engine = input.tag.is_some() && input.tag == self.policy.engine_tag;
        if !is_engine && act != Act::Move {
            self.report.user_acts();
        }
        if self.report.is_closed() || self.report.draining().is_some() || !is_engine {
            let fate = if is_engine || self.report.is_closed() {
                Some(Fate::Pass)
            } else {
                self.go_on(act, now).or_else(|| self.drain(act, now))
            };
            if let Some(fate) = fate {
                if !is_engine {
                    self.tell_next(act, fate);
                }
                return Weighed::Settled(fate);
            }
        }
        let verdict = self.policy.judge(input);
        let source = match verdict {
            GuardVerdict::Pass => Source::Engine,
            GuardVerdict::Discard | GuardVerdict::End(_) => Source::User,
        };
        match act {
            Act::Release(key) => {
                let fate = self.release(source, key);
                if source == Source::User {
                    self.tell_next(act, fate);
                }
                Weighed::Settled(fate)
            }
            // The restore moves the pointer back while the hooks are still in.
            Act::Move if source == Source::Engine => Weighed::Settled(Fate::Pass),
            Act::Move | Act::Scroll | Act::Press(_) => {
                let press = match act {
                    Act::Press(key) => Some((source, key)),
                    Act::Move | Act::Scroll | Act::Release(_) => None,
                };
                let record = self.decide(verdict, press, now);
                Weighed::Open { record, press }
            }
        }
    }

    pub(super) fn settle(&mut self, weighed: Weighed, now: Instant) -> Fate {
        let put = self.put(weighed);
        self.conclude(put, now)
    }

    /// The key goes among those that are withheld before its press is, so that whoever looks after the
    /// end of the lease finds it there.
    pub(super) fn put(&self, weighed: Weighed) -> Put {
        let is_new = match weighed {
            // A repeat of a key the apps saw go down is no press of its own.
            Weighed::Open {
                record: Some(_),
                press: Some((Source::User, key)),
            } => !self.held.contains(&key) && self.report.down.add(key),
            Weighed::Settled(_) | Weighed::Open { .. } => false,
        };
        Put { weighed, is_new }
    }

    /// Withholds an event once the report took it. A lease that ended meanwhile takes nothing: the
    /// event passes, unless it repeats a press that was withheld before.
    pub(super) fn conclude(&mut self, Put { weighed, is_new }: Put, now: Instant) -> Fate {
        let (record, press) = match weighed {
            Weighed::Settled(fate) => return fate,
            Weighed::Open { record, press } => (record, press),
        };
        if record.is_some_and(|record| self.report.record(record)) {
            match press {
                Some((Source::Engine, key)) => {
                    self.withheld.insert(key);
                }
                Some((Source::User, key)) => self.leaves_the_drain(key),
                None => {}
            }
            return Fate::Withhold;
        }
        let Some((source, key)) = press else {
            return Fate::Pass;
        };
        let is_repeat = !is_new && source == Source::User && self.report.down.has(key);
        let is_in_time = self.report.draining().is_some_and(|until| now < until);
        if record.is_some() && is_repeat && is_in_time && !self.report.is_closed() {
            return Fate::Withhold;
        }
        self.forget((source, key));
        if source == Source::User && !self.report.is_closed() && self.is_kept_by_the_drain(key, now)
        {
            return Fate::Withhold;
        }
        if source == Source::User {
            self.tell_next(Act::Press(key), Fate::Pass);
        }
        Fate::Pass
    }

    fn release(&mut self, source: Source, key: Held) -> Fate {
        let is_withheld = self.forget((source, key));
        let is_seen_by_apps = source == Source::User && self.held.remove(&key);
        if is_withheld && !is_seen_by_apps {
            Fate::Withhold
        } else {
            Fate::Pass
        }
    }

    fn is_withheld(&self, (source, key): (Source, Held)) -> bool {
        match source {
            Source::Engine => self.withheld.contains(&key),
            Source::User => self.report.down.has(key),
        }
    }

    /// Whether the press was withheld until now.
    fn forget(&mut self, (source, key): (Source, Held)) -> bool {
        match source {
            Source::Engine => self.withheld.remove(&key),
            Source::User => self.report.down.remove(key),
        }
    }

    /// What an event is withheld for; `None` for one that passes.
    fn decide(
        &mut self,
        verdict: GuardVerdict,
        press: Option<(Source, Held)>,
        now: Instant,
    ) -> Option<Record> {
        let withhold = |signal| Some(Record(signal));
        match (verdict, self.phase) {
            (GuardVerdict::Pass, Phase::Guarding) => None,
            // The engine has no say on a desktop the user took back.
            (GuardVerdict::Pass, Phase::Yielded(_) | Phase::Stopped(_)) => withhold(None),
            (GuardVerdict::End(GuardSignal::Escape), Phase::Guarding | Phase::Yielded(_)) => {
                self.phase = Phase::Stopped(now);
                withhold(Some(GuardSignal::Escape))
            }
            (GuardVerdict::End(GuardSignal::Human), Phase::Guarding) => {
                self.phase = Phase::Yielded(now);
                withhold(Some(GuardSignal::Human))
            }
            (GuardVerdict::Discard, Phase::Guarding) => withhold(None),
            (GuardVerdict::Discard | GuardVerdict::End(_), Phase::Yielded(at)) => {
                (now.duration_since(at) < RESTORE_WITHIN).then(|| withhold(None))?
            }
            // Only the repeats of what is still down, or a held Escape would reach the app.
            (GuardVerdict::Discard | GuardVerdict::End(_), Phase::Stopped(at)) => {
                let is_repeat = press.is_some_and(|press| self.is_withheld(press));
                (is_repeat && now.duration_since(at) < DRAIN_WITHIN).then(|| withhold(None))?
            }
        }
    }
}
