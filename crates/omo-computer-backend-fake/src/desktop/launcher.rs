//! Opening a scripted app: its windows join the listing behind the focused one.

use omo_computer_core::backend::launcher::{AppLauncher, LAUNCH_NEEDS_USER};
use omo_computer_core::backend::{BackendResult, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{AppInfo, AppSource};
use omo_computer_core::untrusted::UntrustedText;

use crate::backend::FakeBackend;
use crate::method::FakeMethod;
use crate::scenario::FakeApp;
use crate::state::FakeState;

fn info(state: &FakeState, app: &FakeApp) -> AppInfo {
    let pid = app.pid.or_else(|| app.windows.first().map(|w| w.pid));
    AppInfo {
        app_key: app.app.clone(),
        name: app.name.clone().unwrap_or_else(|| app.app.clone()),
        pid: app.pid,
        running: app.pid.is_some(),
        source: AppSource::LaunchServices,
        path: pid.and_then(|pid| state.scenario.executable_path.get(&pid).cloned()),
        identity: pid.and_then(|pid| state.scenario.code_identity.get(&pid).cloned()),
        observation: UntrustedText,
    }
}

impl AppLauncher for FakeBackend {
    fn find(&mut self, name: &str) -> BackendResult<Vec<AppInfo>> {
        let state = self.lock();
        Ok(state
            .scenario
            .apps
            .iter()
            .map(|app| info(&state, app))
            .filter(|app| {
                app.app_key.eq_ignore_ascii_case(name) || app.name.eq_ignore_ascii_case(name)
            })
            .collect())
    }

    fn open(&mut self, app: &AppInfo) -> BackendResult<()> {
        self.call(FakeMethod::OpenApp, |state, _| {
            let scripted = state
                .scenario
                .apps
                .iter()
                .find(|entry| entry.app == app.app_key)
                .cloned()
                .ok_or(Refusal::new(EngineCode::InvalidTarget, Reason::AppUnknown))?;
            if scripted.needs_user {
                return Err(LAUNCH_NEEDS_USER);
            }
            self.sink.record(format!("open_app app={}", scripted.app));
            state.scenario.ax.extend(scripted.ax);
            state
                .windows
                .extend(scripted.windows.into_iter().map(|mut window| {
                    window.focused = false;
                    window
                }));
            Ok(())
        })
    }
}
