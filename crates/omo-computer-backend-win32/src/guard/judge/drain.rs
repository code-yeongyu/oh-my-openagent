//! What an ended lease keeps from the apps, and what the next lease goes on with.

use std::sync::Arc;
use std::time::Instant;

use super::{Fate, Judge, Source};
use crate::guard::event::{Act, Held};
use crate::guard::report::Report;

impl Judge {
    /// A key that was withheld in an earlier lease and never came up stays so until it does or that
    /// lease's limit has passed. Until then it is no input to this lease, unless it is
    /// Escape; the next press is.
    pub(super) fn go_on(&mut self, act: Act, now: Instant) -> Option<Fate> {
        let (Act::Press(key) | Act::Release(key)) = act else {
            return None;
        };
        let last = self.last.as_ref();
        // Windows passes on what a lost thread did not answer, and nobody can tell which key that was.
        if last.is_some_and(|last| last.seen.remove(key) || last.was_lost()) {
            self.held.insert(key);
        }
        let drain = self.taken_over(key)?;
        if drain.is_closed() {
            // Its hooks were lost or are out, so an app may have seen the key.
            drain.down.remove(key);
            self.held.insert(key);
            return None;
        }
        let is_in_time = drain.draining().is_some_and(|until| now < until);
        let is_up = matches!(act, Act::Release(_));
        if !is_in_time && !is_up {
            // Its release may have gone where no hook hears it. From here on it is this lease's input.
            drain.down.remove(key);
            return None;
        }
        if act == Act::Press(Held::ESCAPE) && self.report.draining().is_none() {
            // The user's stop wins, though this may be a repeat of an Escape that ended a lease before.
            return None;
        }
        let is_seen_by_apps = is_up && self.held.remove(&key);
        if is_up {
            drain.down.remove(key);
        }
        Some(if is_in_time && !is_seen_by_apps {
            Fate::Withhold
        } else {
            Fate::Pass
        })
    }

    /// The drain of an earlier lease that `key` is in.
    fn taken_over(&self, key: Held) -> Option<Arc<Report>> {
        let last = self.last.as_ref();
        last.filter(|last| last.down.has(key))
            .cloned()
            .or_else(|| self.report.earlier(key))
    }

    /// This lease withheld a press of `key` for itself, so its limit counts from here on.
    pub(super) fn leaves_the_drain(&self, key: Held) {
        if let Some(drain) = self.taken_over(key) {
            drain.down.remove(key);
        }
    }

    /// Whether an earlier lease still keeps `key` from the apps.
    pub(super) fn is_kept_by_the_drain(&self, key: Held, now: Instant) -> bool {
        self.taken_over(key)
            .and_then(|drain| drain.draining())
            .is_some_and(|until| now < until)
    }

    /// After the lease ended: only what was withheld and is still down is kept from the apps.
    pub(super) fn drain(&mut self, act: Act, now: Instant) -> Option<Fate> {
        let is_in_time = now < self.report.draining()?;
        let (Act::Press(key) | Act::Release(key)) = act else {
            return Some(Fate::Pass);
        };
        let press = (Source::User, key);
        if !self.is_withheld(press) {
            return Some(Fate::Pass);
        }
        if !is_in_time || matches!(act, Act::Release(_)) {
            self.forget(press);
        }
        Some(if is_in_time {
            Fate::Withhold
        } else {
            Fate::Pass
        })
    }

    /// The next lease's hooks may be in already, with the keys read that were down before this event.
    pub(super) fn tell_next(&self, act: Act, fate: Fate) {
        match (act, fate) {
            (Act::Press(key), Fate::Pass) => {
                self.report.seen.add(key);
            }
            (Act::Release(key), _) => {
                self.report.seen.remove(key);
            }
            (Act::Press(_), Fate::Withhold) | (Act::Move | Act::Scroll, _) => {}
        }
    }
}
