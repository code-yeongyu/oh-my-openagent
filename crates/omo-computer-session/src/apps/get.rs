//! `apps.get`, in order: the turn's own handle, the window listing, the consent and the gate, the
//! background open, the reservation, the first read. Whatever fails gives back what it took.

use omo_computer_core::backend::launcher::LAUNCH_NEEDS_USER;
use omo_computer_core::backend::{Refusal, Route};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::{AppInfo, Placement, WindowInfo};
use omo_computer_core::methods::Method;
use omo_computer_core::observation::Observation;
use omo_computer_core::params::{AppsGetParams, ReportMode};
use omo_computer_core::report::ActionReport;
use omo_computer_core::requests::{read_apps_get, AppRequest};
use omo_computer_core::results::{AppHandle, ExecReply};
use omo_computer_safety::TargetRef;
use serde_json::{json, Value};

use super::handle::{names, Taken};
use super::APP_REPLACED;
use crate::consent::{AppTarget, UNBOUND_SCOPE};
use crate::grant::Plan;
use crate::liveness::WINDOW_NOT_FOUND;
use crate::mutate::{aimed, gate_refused, Mutation, Refused};
use crate::observe::{Request, NO_CAPTURE};
use crate::reservation::Record;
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

/// macOS lists windows an app keeps and draws nowhere, without a title and on no Space. The user knows none
/// of them. One that is minimized or on another Space is theirs.
const fn is_a_choice(row: &WindowInfo) -> bool {
    row.is_on_screen
        || row.minimized
        || !row.title.is_empty()
        || !matches!(row.placement, Placement::Unknown)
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
        if let Some(id) = self.held_handle(&request)? {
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
        match self.take(&request, fitting) {
            Ok(app) => {
                self.prepare_cursor();
                Ok(AppHandle { launch, ..app })
            }
            Err(error) => Err(match &launch {
                Some(report) => with(error, "report", json!(report)),
                None => error,
            }),
        }
    }

    /// The turn's one usable handle that fits. Two fit no better than two windows do.
    fn held_handle(&mut self, request: &AppRequest) -> Result<Option<String>, Refused> {
        let ids = self
            .handles
            .of_app(&request.name, request.window.as_deref());
        let mut usable = self.usable(ids)?;
        Ok(usable.pop().filter(|_| usable.is_empty()))
    }

    /// The handles among `ids` that a use would accept now.
    fn usable(&mut self, mut ids: Vec<String>) -> Result<Vec<String>, Refused> {
        let mut unread = None;
        ids.retain(|id| match self.check_handle(id) {
            Ok(_) => true,
            Err(refused) => {
                let ended = self.handles.entry(id).is_none_or(|e| e.refused.is_some());
                if !ended {
                    unread = Some(refused);
                }
                false
            }
        });
        unread.map_or(Ok(ids), Err)
    }

    fn read_again(&mut self, id: String, request: &AppRequest) -> Result<AppHandle, Refused> {
        let window = self.check_handle(&id)?;
        let (observation, before) = self.reserve_and_read(&window)?;
        let call_id = request.authority.call_id.clone();
        let taken = Taken { call_id, before };
        self.handles.answered(&id, &window.id, taken);
        Ok(AppHandle {
            id,
            window,
            reused: true,
            launch: None,
            observation,
        })
    }

    /// A read takes time. What it shows is the app's only while the window still is.
    fn still_owned(&mut self, window: &WindowInfo) -> Result<(), Refused> {
        let rows = self.listed()?;
        match rows.iter().find(|row| row.id == window.id) {
            None => Err(WINDOW_NOT_FOUND.into()),
            Some(row) if row.identity != window.identity || row.app_key != window.app_key => {
                Err(APP_REPLACED.into())
            }
            Some(_) => Ok(()),
        }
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
        } else {
            rows.retain(is_a_choice);
        }
        Ok(rows)
    }

    /// The one app `name` names, running or not.
    fn installed(&mut self, name: &str) -> Result<AppInfo, Refused> {
        let launcher = self.backend.launcher().ok_or(LAUNCH_NEEDS_USER)?;
        let mut found = launcher.find(name)?;
        if found.len() > 1 {
            self.admit(None)?;
            // An app's key and name are all a choice needs, and all a refusal of the app would tell.
            let candidates: Vec<_> = found
                .iter()
                .map(|app| json!({ "appKey": app.app_key, "name": app.name }))
                .collect();
            return Err(with(AMBIGUOUS.into(), "candidates", json!(candidates)));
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

    /// The user's consent to act, on `app` when one is known.
    fn admit(&self, app: Option<&AppTarget>) -> Result<(), Refused> {
        let consent = &self.funnel.control.consent;
        consent.admit_exec(app).map(drop).map_err(|denial| Refused {
            detail: denial.detail.map(Box::new),
            ..denial.refusal.refusal().into()
        })
    }

    fn take(
        &mut self,
        request: &AppRequest,
        mut fitting: Vec<WindowInfo>,
    ) -> Result<AppHandle, Refused> {
        if fitting.len() > 1 {
            // The titles are the app's own. A user who keeps the app out keeps them out too.
            for row in &fitting {
                self.admit(Some(&AppTarget::owner_of(self.backend.as_ref(), row)))?;
            }
            return Err(with(AMBIGUOUS.into(), "candidates", json!(fitting)));
        }
        let window = fitting.pop().ok_or(WINDOW_NOT_FOUND)?;
        // The app may have been asked for by another of its names. A window has one handle.
        let held = self.handles.of_window(&window.id);
        if let Some(id) = self.usable(held)?.pop() {
            return self.read_again(id, request);
        }
        let (observation, before) = self.reserve_and_read(&window)?;
        let permissions = self.permissions();
        let call_id = request.authority.call_id.clone();
        let taken = Taken { call_id, before };
        let id = self
            .handles
            .create(&request.name, &window, permissions, taken);
        Ok(AppHandle {
            id,
            window,
            reused: false,
            launch: None,
            observation,
        })
    }

    /// The window's state, and what this session held of the window before. A read that fails
    /// leaves that as it was.
    fn reserve_and_read(
        &mut self,
        window: &WindowInfo,
    ) -> Result<(Observation, Option<Record>), Refused> {
        let control = &self.funnel.control;
        let before = control.reservations.held(&control.token, &window.id);
        let plan = self.admit_handle(&window.id)?;
        let read = self.observe_request(&Request::of(&window.id));
        let owned = read
            .map_err(|unresolved| unresolved.refusal.into())
            .and_then(|observation| self.still_owned(window).map(|()| observation));
        match owned {
            Ok(observation) => {
                self.funnel.control.reported(&plan);
                Ok((observation, before))
            }
            Err(refused) => {
                let control = &mut self.funnel.control;
                control
                    .reservations
                    .restore(&control.token, &window.id, before);
                Err(refused)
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
