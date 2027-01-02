//! One update at a time on the helper's pipe, and what its acknowledgement has to prove. An update that
//! needs an answer waits for it; a sample of the cursor is sent and looked after later.

use std::time::Instant;

use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame};

use super::client::Client;
use super::wire::{self, Reply, Request, Update};
use super::{Mark, PresenceFault, Renderer};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Asked {
    Start,
    Draw(CursorTraceAction),
    Lease,
}

/// The one update the helper has not acknowledged yet.
pub(super) struct Owed {
    seq: u64,
    asked: Asked,
    until: Instant,
}

impl Renderer {
    /// Sends `update` and waits for its acknowledgement.
    pub(super) fn send(&mut self, update: Update<'_>) -> Result<(), PresenceFault> {
        let accepted = self.exchange(update);
        if accepted.is_err() {
            self.retire();
        }
        accepted
    }

    pub(super) fn retire(&mut self) {
        self.client = None;
        self.panels.clear();
        self.owed = None;
        self.waiting = None;
    }

    fn exchange(&mut self, update: Update<'_>) -> Result<(), PresenceFault> {
        // The end of a border has one limit, a sample that is still unanswered included.
        let hidden_by = matches!(update, Update::Lease { active: false })
            .then(|| Instant::now() + self.limits.hide);
        self.hurry(hidden_by);
        self.answer()?;
        self.post(update)?;
        self.hurry(hidden_by);
        self.answer()
    }

    fn hurry(&mut self, by: Option<Instant>) {
        if let (Some(owed), Some(by)) = (self.owed.as_mut(), by) {
            owed.until = owed.until.min(by);
        }
    }

    /// Sends `update` to a helper that owes no acknowledgement.
    pub(super) fn post(&mut self, update: Update<'_>) -> Result<(), PresenceFault> {
        let client = self.client.as_ref().ok_or(PresenceFault::HelperGone)?;
        let (asked, limit) = match update {
            Update::Start { .. } => (Asked::Start, self.limits.start),
            Update::Draw {
                display,
                x,
                y,
                action,
            } => {
                self.mark = Some(Mark { display, x, y });
                (Asked::Draw(action), self.limits.update)
            }
            Update::Lease { active } => {
                self.leased = active;
                let limit = if active {
                    self.limits.update
                } else {
                    self.limits.hide
                };
                (Asked::Lease, limit)
            }
        };
        let seq = self.seq + 1;
        client.send(&Request { seq, update })?;
        let until = Instant::now() + limit;
        self.owed = Some(Owed { seq, asked, until });
        Ok(())
    }

    /// Waits for the acknowledgement the helper owes, if it owes one.
    pub(super) fn answer(&mut self) -> Result<(), PresenceFault> {
        let Some(owed) = self.owed.take() else {
            return Ok(());
        };
        let client = self.client.as_ref().ok_or(PresenceFault::HelperGone)?;
        let left = owed.until.saturating_duration_since(Instant::now());
        let reply = client.reply(left, &self.guard)?;
        self.accept(&owed, &reply)
    }

    /// Takes the acknowledgement that is there, then sends the sample that waited for it.
    pub(super) fn advance(&mut self) -> Result<(), PresenceFault> {
        if let Some(owed) = self.owed.take() {
            let client = self.client.as_ref().ok_or(PresenceFault::HelperGone)?;
            match client.try_reply() {
                Some(reply) => self.accept(&owed, &reply?)?,
                None if Instant::now() >= owed.until => return Err(PresenceFault::Timeout),
                None => {
                    self.owed = Some(owed);
                    return Ok(());
                }
            }
        }
        let Some(sample) = self.waiting.take() else {
            return Ok(());
        };
        match sample.display.parse() {
            Ok(display) if self.covers(display, sample.x, sample.y) => self.post(Update::Draw {
                display,
                x: sample.x,
                y: sample.y,
                action: sample.action,
            }),
            // A path between two displays crosses points that are on neither.
            Ok(_) | Err(_) => Ok(()),
        }
    }

    fn accept(&mut self, owed: &Owed, reply: &Reply) -> Result<(), PresenceFault> {
        let pid = self.client.as_ref().map(Client::pid);
        if Some(reply.pid) != pid
            || reply.seq != owed.seq
            || reply.time_ms < self.time_ms
            || reply.lease != self.leased
        {
            return Err(PresenceFault::Protocol);
        }
        let panels = wire::panels(&reply.panels)?;
        if owed.asked != Asked::Start && panels != self.panels {
            return Err(PresenceFault::Surface);
        }
        if !self.shows(reply) {
            return Err(PresenceFault::Mark);
        }
        self.panels = panels;
        self.seq = owed.seq;
        self.time_ms = reply.time_ms;
        if let (Asked::Draw(action), Some(mark)) = (owed.asked, self.mark) {
            self.frame = Some(CursorTraceFrame {
                t_ms: self.time_ms,
                x: mark.x,
                y: mark.y,
                display: mark.display.to_string(),
                action,
            });
        }
        Ok(())
    }

    /// Whether the helper drew the current mark, and only that.
    fn shows(&self, reply: &Reply) -> bool {
        match (self.mark, &reply.mark) {
            (None, None) => true,
            (Some(sent), Some(drawn)) => {
                drawn.display == sent.display
                    && drawn.colour == self.colour
                    && (drawn.x - sent.x).abs() <= 0.5
                    && (drawn.y - sent.y).abs() <= 0.5
            }
            (Some(_), None) | (None, Some(_)) => false,
        }
    }
}
