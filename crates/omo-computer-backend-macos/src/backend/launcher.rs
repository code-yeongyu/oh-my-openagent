//! Finding an application by name and opening it while the user keeps the foreground.

use omo_computer_core::backend::launcher::{AppLauncher, LAUNCH_NEEDS_USER};
use omo_computer_core::backend::{Backend, BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{AppInfo, AppSource};
use omo_computer_core::untrusted::UntrustedText;

use super::host::Host;
use super::{Desktop, MacBackend};
use crate::apps::{self, Found, Request};

/// The application is no longer the one that was found and admitted.
const NOT_FOUND_BEFORE: Refusal = Refusal::new(EngineCode::InvalidTarget, Reason::AppUnknown);

impl<D: Desktop> MacBackend<D> {
    /// A running one is named as its windows are, so consent and a stop know both as one.
    fn info(&self, found: &Found) -> AppInfo {
        let Found { bundle, name, pid } = found;
        AppInfo {
            app_key: bundle.id.clone(),
            name: name.clone(),
            pid: *pid,
            running: pid.is_some(),
            source: AppSource::LaunchServices,
            path: pid
                .and_then(|pid| self.host.executable_path(pid))
                .or_else(|| Some(bundle.executable.clone())),
            identity: pid.and_then(|pid| self.code_identity(pid)),
            observation: UntrustedText,
        }
    }
}

impl<D: Desktop> AppLauncher for MacBackend<D> {
    fn find(&mut self, name: &str) -> BackendResult<Vec<AppInfo>> {
        let found = D::on_apps(self.ax.lock().server_mut(), |desk| apps::find(desk, name))
            .ok_or(LAUNCH_NEEDS_USER)??;
        self.found = found
            .into_iter()
            .map(|found| (self.info(&found), found.bundle))
            .collect();
        Ok(self.found.iter().map(|(info, _)| info.clone()).collect())
    }

    /// Opens the very application [`Self::find`] answered, which is what the session admitted.
    fn open(&mut self, app: &AppInfo) -> BackendResult<()> {
        let admitted = self.found.iter().find(|(info, _)| info == app);
        let (_, bundle) = admitted.ok_or(NOT_FOUND_BEFORE)?;
        let request = Request {
            target: &bundle.path,
            admit: &mut |now| (now == bundle).then_some(()).ok_or(NOT_FOUND_BEFORE),
            interrupted: &mut || self.guard.has_ended() || self.stop.is_pressed(),
        };
        D::on_apps(self.ax.lock().server_mut(), |desk| {
            apps::open(desk, request)
        })
        .ok_or(LAUNCH_NEEDS_USER)?
        .map(drop)
        .map_err(|failure| failure.refusal())
    }
}
