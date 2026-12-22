//! `apps.get`, in order: the turn's own handle, the window listing, the consent and the gate, the
//! background open, the reservation, the first read. Whatever fails gives back what it took.

use omo_computer_core::backend::launcher::LAUNCH_NEEDS_USER;
use omo_computer_core::backend::{Refusal, Route};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{AppInfo, WindowInfo};
use omo_computer_core::methods::Method;
use omo_computer_core::observation::Observation;
use omo_computer_core::params::{AppsGetParams, ReportMode};
use omo_computer_core::report::ActionReport;
use omo_computer_core::requests::{read_apps_get, AppRequest};
use omo_computer_core::results::{AppHandle, ExecReply};
use omo_computer_safety::{Call, TargetRef, VerbKind};
use serde_json::{json, Value};

use super::handle::names;
use crate::consent::{AppTarget, UNBOUND_SCOPE};
use crate::grant::Plan;
use crate::liveness::WINDOW_NOT_FOUND;
use crate::mutate::{gate_refused, Mutation, Refused};
use crate::observe::{Request, NO_CAPTURE};
use crate::{Session, NOT_OPEN};

/// Several windows or apps answer to the name; the candidates ride beside it.
const AMBIGUOUS: Refusal = Refusal::new(EngineCode::InvalidTarget, Reason::Ambiguous);

/// Adds a member to the refusal's wire data.
fn with(mut refused: Refused, member: &str, value: Value) -> Refused {
    let detail = refused.detail.get_or_insert_with(|| Box::new(json!({})));
    if let Some(fields) = detail.as_object_mut() {
        fields.insert(member.to_owned(), value);
    }
    refused
}

fn aimed(target: TargetRef<'_>) -> Call<'_> {
    Call {
        verb: VerbKind::Keyboard,
        target,
        points: Vec::new(),
        chord: None,
        force: false,
    }
}

impl Session {
    /// The app `name` as a handle, with its first state.
    ///
    /// # Errors
    /// The consent's, the gate's or the reservation's refusal; `InvalidTarget{ambiguous}` with
    /// the candidates; `Internal{launch_needs_user}` when only the user can open the app. No
    /// refusal leaves a handle or a reservation behind. One that comes after the app was opened
    /// carries the `report` of that.
    pub fn get_app(&mut self, params: AppsGetParams) -> Result<AppHandle, Refused> {
        let opened = self.opened.as_ref().ok_or(NOT_OPEN)?;
        if opened.report_mode != ReportMode::Object {
            return Err(NO_CAPTURE.into());
        }
        let request = read_apps_get(params);
        self.reconcile_stop();
        self.handles.enter_turn(request.authority.run_generation);
        if let Some(id) = self.held_handle(&request) {
            return self.read_again(id, &request);
        }
        let mut fitting = self.fitting(&request, &request.name)?;
        let mut launch = None;
        if fitting.is_empty() {
            // A window may be listed under another name than the one the user knows.
            let app = self.installed(&request.name)?;
            fitting = self.fitting(&request, &app.app_key)?;
            if fitting.is_empty() {
                if request.window.is_some() {
                    // The caller chose a window that is gone, not a new one.
                    return Err(WINDOW_NOT_FOUND.into());
                }
                let report = self.open_app(&app, &request)?;
                fitting = self
                    .fitting(&request, &app.app_key)
                    .map_err(|error| with(error, "report", json!(report)))?;
                launch = Some(report);
            }
        }
        self.take(&request, fitting)
            .map(|(id, window, observation)| AppHandle {
                id,
                window,
                reused: false,
                launch: launch.clone(),
                observation,
            })
            .map_err(|error| match &launch {
                Some(report) => with(error, "report", json!(report)),
                None => error,
            })
    }

    fn held_handle(&mut self, request: &AppRequest) -> Option<String> {
        let held = self
            .handles
            .of_app(&request.name, request.window.as_deref())?;
        let id = held.id.clone();
        self.check_handle(&id).is_ok().then_some(id)
    }

    fn read_again(&mut self, id: String, request: &AppRequest) -> Result<AppHandle, Refused> {
        let window = self.check_handle(&id)?;
        let observation = self.reserve_and_read(&window)?;
        self.handles
            .reserved(&id, request.authority.call_id.as_deref());
        Ok(AppHandle {
            id,
            window: self.window_named(&window)?,
            reused: true,
            launch: None,
            observation,
        })
    }

    fn window_named(&mut self, id: &str) -> Result<WindowInfo, Refused> {
        self.listed()?
            .into_iter()
            .find(|row| row.id == id)
            .ok_or_else(|| WINDOW_NOT_FOUND.into())
    }

    /// The app's windows, or the one the caller chose among them.
    fn fitting(&mut self, request: &AppRequest, name: &str) -> Result<Vec<WindowInfo>, Refused> {
        let mut rows = self.listed()?;
        rows.retain(|row| names(name, &row.app, &row.app_key));
        if rows.is_empty() {
            return Ok(rows);
        }
        if let Some(chosen) = &request.window {
            rows.retain(|row| row.id == *chosen);
            if rows.is_empty() {
                return Err(WINDOW_NOT_FOUND.into());
            }
        }
        Ok(rows)
    }

    /// The one app `name` names, running or not.
    fn installed(&mut self, name: &str) -> Result<AppInfo, Refused> {
        let launcher = self.backend.launcher().ok_or(LAUNCH_NEEDS_USER)?;
        let mut found = launcher.find(name)?;
        if found.len() > 1 {
            return Err(with(AMBIGUOUS.into(), "candidates", json!(found)));
        }
        found.pop().ok_or_else(|| UNBOUND_SCOPE.into())
    }

    /// Opens `app` through the funnel, so consent, gate, stop and audit apply to it as to any
    /// other effect.
    fn open_app(&mut self, app: &AppInfo, request: &AppRequest) -> Result<ActionReport, Refused> {
        let call = aimed(TargetRef::App(app.into()));
        let ExecReply(report) = self.mutate(Mutation::opening(call, app, &request.authority))?;
        report.ok_or_else(|| Refusal::bare(EngineCode::Internal).into())
    }

    fn take(
        &mut self,
        request: &AppRequest,
        mut fitting: Vec<WindowInfo>,
    ) -> Result<(String, WindowInfo, Observation), Refused> {
        if fitting.len() > 1 {
            // The titles are the app's own. A user who keeps the app out keeps them out too.
            for row in &fitting {
                let app = AppTarget::owner_of(self.backend.as_ref(), row);
                self.funnel
                    .control
                    .consent
                    .admit_exec(Some(&app))
                    .map_err(|denial| Refused {
                        detail: denial.detail.map(Box::new),
                        ..denial.refusal.refusal().into()
                    })?;
            }
            return Err(with(AMBIGUOUS.into(), "candidates", json!(fitting)));
        }
        let window = fitting.pop().ok_or(WINDOW_NOT_FOUND)?;
        let observation = self.reserve_and_read(&window.id)?;
        let permissions = self.permissions();
        let call_id = request.authority.call_id.as_deref();
        let id = self
            .handles
            .create(&request.name, &window, permissions, call_id);
        Ok((id, window, observation))
    }

    fn reserve_and_read(&mut self, window: &str) -> Result<Observation, Refused> {
        let plan = self.admit_handle(window)?;
        let read = self.observe_request(&Request::of(window));
        match read {
            Ok(observation) => {
                self.funnel.control.reported(&plan);
                Ok(observation)
            }
            Err(unresolved) => {
                let control = &mut self.funnel.control;
                control.reservations.release(&control.token, window);
                Err(unresolved.refusal.into())
            }
        }
    }

    /// The gate an input on the window would pass, then its reservation. It takes no lease.
    fn admit_handle(&mut self, window: &str) -> Result<Plan, Refused> {
        let call = aimed(TargetRef::Window(window));
        let epoch = self.guard.supervisor().stop_epoch();
        let plan = self.funnel.control.plan(
            self.backend.as_mut(),
            (Method::AppsGet, &call.target, Route::Ax),
            epoch,
        );
        self.guard
            .admit_on_with(self.backend.as_mut(), &call, plan.stages)
            .map_err(|refused| gate_refused(refused, &plan).1)?;
        self.funnel
            .control
            .commit(self.backend.as_mut(), &plan, epoch)?;
        Ok(plan)
    }
}
