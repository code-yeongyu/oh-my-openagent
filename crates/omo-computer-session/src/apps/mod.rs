//! App handles: `apps.get` finds an app by name, asks the consent and the gate, opens it in the
//! background when it has no window, reserves the window and answers its first state. The handle
//! it gives out is a name for that window, never a permission: every request that uses it is
//! checked again here and then takes the same path as one that names the window.

mod get;
mod handle;

#[cfg(test)]
mod tests;

pub(crate) use handle::Handles;

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::WindowInfo;

use crate::liveness::WINDOW_NOT_FOUND;
use crate::mutate::Refused;
use crate::{Session, NOT_OPEN};
use handle::{Permissions, PREFIX};

/// The app was replaced: another process, or another app, owns the window now.
const APP_REPLACED: Refusal = Refusal::new(EngineCode::WindowNotFound, Reason::IdentityChanged);

/// What the user allows changed after the handle was given out.
const PERMISSIONS_CHANGED: Refusal =
    Refusal::new(EngineCode::ControlRequired, Reason::AuthorityChanged);

/// No handle of this session, or one of an earlier turn.
const UNKNOWN_HANDLE: Refusal = Refusal::bare(EngineCode::InvalidTarget);

impl Session {
    /// Starts a request on `target`: a handle becomes the window it stands for, and stays bound to
    /// the request, so the funnel checks it once more right before it sends.
    ///
    /// # Errors
    /// Why the handle can no longer be used.
    pub fn bind_target(&mut self, target: Option<&mut String>) -> Result<(), Refused> {
        self.handles.bound = None;
        let Some(target) = target.filter(|target| target.starts_with(PREFIX)) else {
            return Ok(());
        };
        if self.opened.is_none() {
            return Err(NOT_OPEN.into());
        }
        self.reconcile_stop();
        let window = self.check_handle(target)?;
        self.handles.bound = Some(std::mem::replace(target, window.id));
        Ok(())
    }

    /// The running request's handle, checked after everything that may have taken time.
    pub(crate) fn recheck_bound_handle(&mut self) -> Result<(), Refused> {
        match self.handles.bound.clone() {
            Some(id) => self.check_handle(&id).map(drop),
            None => Ok(()),
        }
    }

    /// Gives back what the `apps.get` call `call_id` took: its handle and its reservation. Both
    /// stay while another call, earlier or later, was answered with them.
    pub fn release_app(&mut self, call_id: &str) {
        if let Some((window, before)) = self.handles.release(call_id) {
            let control = &mut self.funnel.control;
            control
                .reservations
                .restore(&control.token, &window, before);
        }
    }

    fn permissions(&self) -> Permissions {
        let control = &self.funnel.control;
        Permissions {
            consent: control.consent.revision(),
            lost_grants: control.grant.losses(),
            stop_epoch: self.guard.supervisor().stop_epoch(),
        }
    }

    /// A handle that is refused once stays refused: the same window id may come back for
    /// something else.
    fn check_handle(&mut self, id: &str) -> Result<WindowInfo, Refused> {
        let entry = self.handles.entry(id).ok_or(UNKNOWN_HANDLE)?;
        if let Some(refusal) = &entry.refused {
            return Err(refusal.clone().into());
        }
        let window = entry.window.clone();
        // A listing that fails says nothing about the handle.
        let listed = self.listed()?.into_iter().find(|row| row.id == window);
        let permissions = self.permissions();
        let entry = self.handles.entry(id).ok_or(UNKNOWN_HANDLE)?;
        let refusal = match listed {
            None => WINDOW_NOT_FOUND,
            Some(row) if row.identity != entry.identity || row.app_key != entry.app_key => {
                APP_REPLACED
            }
            Some(_) if permissions != entry.permissions => PERMISSIONS_CHANGED,
            Some(row) => return Ok(row),
        };
        entry.refused = Some(refusal.clone());
        Err(refusal.into())
    }
}
