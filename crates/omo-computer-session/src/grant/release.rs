//! The end of a piece of work under the foreground lease. Every end of a lease goes through
//! [`Control::finish_lease`], which takes the lease and so runs once whatever comes together; here is
//! what it leaves of the approval, and what the host is told of the desktop.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::EngineCode;
use omo_computer_core::report::FocusRestoration as Status;

use super::{Control, CANCELLED};
use crate::consent::AppTarget;
use crate::presence::LeaseEnd;
use crate::Session;

/// What a lease gave back at its end; `None` where it had moved nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Restoration {
    pub focus: Option<Status>,
    pub space: Option<Status>,
}

impl Restoration {
    /// What there is to say when nobody has heard of `earlier` yet: a later lease that moved nothing, or
    /// came back, does not undo a return that failed.
    pub(super) fn after(self, earlier: &Self) -> Self {
        let failed = |status: Option<Status>| status.filter(|status| *status == Status::Failed);
        Self {
            focus: failed(earlier.focus).or(self.focus),
            space: failed(earlier.space).or(self.space),
        }
    }

    /// Something the lease had moved is still where the lease put it.
    pub(crate) fn has_failed(&self) -> bool {
        [self.focus, self.space].contains(&Some(Status::Failed))
    }
}

impl Control {
    /// What the end of a lease leaves of the approval it was taken under. After the user ended it
    /// nothing brings it back but a new approval, so a cell that catches the error cannot either.
    pub(super) fn close_approval(&mut self, why: LeaseEnd, app: Option<&AppTarget>) {
        self.grant.lease_ended();
        match why {
            LeaseEnd::Escape => {
                self.consent.stop_foreground(app);
                self.grant.suspend();
            }
            LeaseEnd::Takeover => self.grant.suspend(),
            LeaseEnd::Cancelled => self.grant.revoke(),
            // The host's own ends, and those the user did not ask for. A stop revokes by itself.
            LeaseEnd::Release
            | LeaseEnd::DisplayRelease
            | LeaseEnd::Lock
            | LeaseEnd::PresenceLost
            | LeaseEnd::Stop
            | LeaseEnd::Idle
            | LeaseEnd::Deadline
            | LeaseEnd::GuardBlind => {}
        }
    }
}

impl Session {
    /// `control.revoke`: the grant and any lease end now, and the agent's cursor goes. [`Self::desktop_returned`] says how it went.
    pub fn control_revoke(&mut self) {
        self.funnel.control.grant.revoke();
        self.control_release();
        self.clear_cursor();
    }

    /// Whether the user has the desktop back, asked at the end of a piece of work. Whatever its calls
    /// left down goes up first.
    ///
    /// # Errors
    /// `InputFailed` when a key or button may still be down; `FocusRestoreFailed` when a lease left
    /// the focus or a Space where it had moved them and no report said so yet.
    pub fn desktop_returned(&mut self) -> Result<(), Refusal> {
        self.release_after_cell()?;
        if self.funnel.control.restoration.has_failed() {
            self.funnel.control.restoration = Restoration::default();
            return Err(Refusal::bare(EngineCode::FocusRestoreFailed));
        }
        Ok(())
    }

    /// What a refused call says of the desktop it left. A cancelled call is the last word on its
    /// lease, and a failed return is said once; anything else the next report says too.
    pub(crate) fn restoration_of(&mut self, code: EngineCode) -> Restoration {
        let restoration = &mut self.funnel.control.restoration;
        if code == EngineCode::Cancelled || restoration.has_failed() {
            std::mem::take(restoration)
        } else {
            restoration.clone()
        }
    }

    /// The call is over, whatever it answered. A cancel that came after its last wait still ends the
    /// lease; the next call is not cancelled.
    pub fn call_over(&mut self) {
        self.poll_guard();
        let control = &mut self.funnel.control;
        control.grant.call_over(control.cancel.is_requested());
        control.cancel.clear();
    }

    /// # Errors
    /// The host cancelled the call: nobody reads what it would still look up.
    pub(crate) fn refuse_cancelled(&self) -> Result<(), Refusal> {
        if self.funnel.control.cancel.is_requested() {
            Err(CANCELLED)
        } else {
            Ok(())
        }
    }
}
