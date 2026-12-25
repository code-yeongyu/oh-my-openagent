//! One snapshot per lease. Only successful engine writes advance the expected state.
use std::time::Duration;

use omo_computer_core::backend::foreground::{Foreground, Origin, Visit};
use omo_computer_core::backend::{Backend, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::report::FocusRestoration as Status;
use omo_computer_safety::gate::verdicts::LeaseRefusal;

use super::state::holder_detail;
use super::Control;
use crate::consent::AppTarget;
use crate::lease::SlotRefusal;
use crate::mutate::{Refused, TRANSACTION_FAILED};
use crate::presence::LeaseEnd;
use crate::reservation::AFTER_REPORT_MS;

const UNSUPPORTED: Refusal = Refusal::bare(EngineCode::SpaceUnsupported);

pub(crate) struct Lease {
    pub epoch: u64,
    /// The app of the last call under the lease: what Escape stops.
    pub app: Option<AppTarget>,
    pub guard_end: Option<LeaseEnd>,
    original: Origin,
    expected: Origin,
    last_report: u64,
    backend_report: Option<u64>,
}

#[cfg(test)]
impl Lease {
    pub(super) fn for_test(original: Origin, expected: Origin) -> Self {
        Self {
            epoch: 0,
            app: None,
            guard_end: None,
            original,
            expected,
            last_report: 0,
            backend_report: None,
        }
    }

    pub(super) fn expected(&self) -> &Origin {
        &self.expected
    }
}

#[derive(Default)]
pub(crate) struct Restoration {
    pub focus: Option<Status>,
    pub space: Option<Status>,
}

impl Control {
    pub(crate) fn begin_lease(
        &mut self,
        backend: &mut dyn Backend,
        epoch: u64,
        app: Option<&AppTarget>,
    ) -> Result<(), Refused> {
        self.slot
            .acquire(&self.token)
            .map_err(|error| match error {
                SlotRefusal::Held(holder) => Refused {
                    detail: Some(Box::new(holder_detail(&holder))),
                    ..LeaseRefusal::InputBusy.refusal().into()
                },
                SlotRefusal::LockUnavailable => TRANSACTION_FAILED.into(),
            })?;
        if let Err(refusal) = self.arm_guard(backend) {
            self.slot.release(&self.token);
            return Err(refusal.into());
        }
        let snapshot = backend
            .foreground()
            .ok_or(UNSUPPORTED)
            .and_then(|f| f.origin());
        let original = match snapshot.and_then(|origin| {
            self.presence.begin(backend).map_err(|r| r.refusal())?;
            Ok(origin)
        }) {
            Ok(origin) => origin,
            Err(error) => {
                let ended = self.ended_before_it_began(app);
                self.slot.release(&self.token);
                return Err(ended.unwrap_or(error).into());
            }
        };
        self.lease_generation = self.lease_generation.wrapping_add(1);
        self.lease = Some(Lease {
            epoch,
            app: app.cloned(),
            guard_end: None,
            expected: original.clone(),
            original,
            last_report: self.now_ms(),
            backend_report: backend.clock().map(|c| c.now_ms()),
        });
        Ok(())
    }

    /// Ends the lease for `asked`, unless the user's input ended it already.
    pub(super) fn finish_lease(&mut self, backend: &mut dyn Backend, asked: LeaseEnd) {
        let mut why = asked;
        self.preview.discard_pending();
        if let Some(lease) = self.lease.take() {
            let (app, seen) = (lease.app.clone(), lease.guard_end);
            self.restoration = lease.restore(backend);
            let end = self.last_word(asked, seen);
            if end != asked {
                // The running call hears of it too, or it would take the lease again.
                self.interrupted = Some(end);
                why = end;
            }
            if why == LeaseEnd::Escape {
                self.consent.stop_foreground(app.as_ref());
            }
            self.presence.end(why);
            self.slot.release(&self.token);
        }
        // `display.release` parks the display whatever the user pressed meanwhile.
        let cause = match asked {
            LeaseEnd::DisplayRelease => asked,
            _ => why,
        };
        self.lease_hook.lease_ended(backend, cause);
    }

    pub(crate) fn pointer_sent(&mut self, point: omo_computer_core::params::Point) {
        if let Some(lease) = &mut self.lease {
            lease.expected.pointer = Some(point);
        }
    }

    pub(crate) fn renew(&mut self, backend: &dyn Backend) {
        let now = self.now_ms();
        if let Some(lease) = &mut self.lease {
            lease.last_report = now;
            lease.backend_report = backend.clock().map(|c| c.now_ms());
        }
    }

    pub(super) fn idle_remaining(&self, backend: &dyn Backend) -> Option<Duration> {
        let lease = self.lease.as_ref()?;
        let elapsed = self.now_ms().saturating_sub(lease.last_report);
        let backend_elapsed = lease
            .backend_report
            .zip(backend.clock())
            .map_or(0, |(start, clock)| clock.now_ms().saturating_sub(start));
        Some(Duration::from_millis(
            AFTER_REPORT_MS.saturating_sub(elapsed.max(backend_elapsed)),
        ))
    }

    pub(crate) fn visit(
        &mut self,
        backend: &mut dyn Backend,
        target: Option<&str>,
    ) -> Result<(), Refusal> {
        let lease = self.lease.as_mut().ok_or(TRANSACTION_FAILED)?;
        let surface = backend.foreground().ok_or(UNSUPPORTED)?;
        if surface.origin()? != lease.expected {
            return Err(Refusal::bare(EngineCode::UserIntervened));
        }
        let Some(window) = target.filter(|id| !super::is_global_target(Some(id))) else {
            return Ok(());
        };
        // Recorded before the guard is asked: an end of the lease takes back only what the lease
        // knows to be its own.
        let entered = surface
            .enter(window)
            .and_then(|visit| lease.record(surface, window, visit));
        if matches!(&entered, Err(refusal) if refusal.code == EngineCode::UserIntervened) {
            // A guard that was lost meanwhile cannot say that it was the user.
            lease.guard_end.get_or_insert(LeaseEnd::Takeover);
        }
        // The user's input during the activation outranks what became of it.
        self.poll_guard(backend);
        self.guard_refusal(true).map_or(entered, Err)
    }
}

impl Lease {
    /// Checks the activation by reading the desktop, and makes it the state the lease expects.
    fn record(
        &mut self,
        surface: &mut dyn Foreground,
        window: &str,
        visit: Visit,
    ) -> Result<(), Refusal> {
        let current = surface.origin()?;
        let verified =
            current.front_window.as_deref() == Some(window) && current.key_pid == Some(visit.pid);
        // A partial activation that does not verify never advances the lease's expected state;
        // only a verified activation is recorded as owned.
        if !verified {
            return Err(UNSUPPORTED);
        }
        self.expected.front_window = current.front_window.clone();
        self.expected.key_pid = current.key_pid;
        if let Some((display, space)) = visit.space {
            if current.spaces.get(&display) != Some(&space) {
                return Err(UNSUPPORTED);
            }
            self.expected.spaces.insert(display, space);
        } else if !current.spaces.is_empty() {
            return Err(UNSUPPORTED);
        }
        if current.pointer != self.expected.pointer || current.spaces != self.expected.spaces {
            return Err(Refusal::bare(EngineCode::UserIntervened));
        }
        Ok(())
    }

    pub fn restore(self, backend: &mut dyn Backend) -> Restoration {
        let mut result = Restoration::default();
        let Some(surface) = backend.foreground() else {
            return self.failed();
        };
        let Ok(observed) = surface.origin() else {
            return self.failed();
        };
        let mut desired = observed.clone();
        let original = self.original;
        let expected = self.expected;
        let mut focus_moved = false;
        let mut focus_restore = false;
        if observed.front_window == expected.front_window {
            if original.front_window != observed.front_window {
                desired.front_window = original.front_window;
                focus_restore = true;
            }
        } else {
            focus_moved = true;
        }
        if observed.key_pid == expected.key_pid {
            if original.key_pid != observed.key_pid {
                desired.key_pid = original.key_pid;
                focus_restore = true;
            }
        } else {
            focus_moved = true;
        }
        if observed.pointer == expected.pointer && original.pointer.is_some() {
            desired.pointer = original.pointer;
        }
        let mut space_moved = false;
        for (display, space) in &original.spaces {
            if observed.spaces.get(display) == expected.spaces.get(display) {
                if Some(space) != observed.spaces.get(display) {
                    desired.spaces.insert(display.clone(), space.clone());
                }
            } else {
                space_moved = true;
            }
        }
        let space_restore = desired.spaces != observed.spaces;
        let after = if desired == observed {
            Some(observed.clone())
        } else {
            surface.restore(&observed, &desired).ok()
        };
        if focus_restore {
            result.focus = Some(status(after.as_ref().is_some_and(|a| {
                a.front_window == desired.front_window && a.key_pid == desired.key_pid
            })));
        } else if focus_moved {
            result.focus = Some(Status::UserMovedOn);
        }
        if space_restore {
            result.space = Some(status(
                after.as_ref().is_some_and(|a| a.spaces == desired.spaces),
            ));
        } else if space_moved {
            result.space = Some(Status::UserMovedOn);
        }
        result
    }

    fn failed(&self) -> Restoration {
        Restoration {
            focus: Some(Status::Failed),
            space: (!self.original.spaces.is_empty()).then_some(Status::Failed),
        }
    }
}

fn status(success: bool) -> Status {
    if success {
        Status::Restored
    } else {
        Status::Failed
    }
}
