//! How a verb's input reaches the OS: the route a call takes and the key events it sends.

mod ladder;

use super::Mutation;
use crate::grant::GrantKind;
use crate::intervention::user_active_in_target;
use crate::Session;

use omo_computer_core::backend::{InputEvent, Refusal, Route, WindowFilter};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::{Delivery, ReportMode};
use omo_computer_core::report::Escalation;

pub(crate) fn key_event(key: &str, down: bool) -> InputEvent {
    InputEvent::Key {
        key: key.to_owned(),
        down,
    }
}

/// A call aimed at a window goes to that window in the background unless it asks for the
/// foreground; a call with no target can only reach the foreground, and one that asks for the
/// background without naming its window (no target, or `desktop`) is refused before anything is sent (row 21a, IS-2).
///
/// # Errors
/// `BackgroundUnavailable{target_unknown}` (next call `computer.window(sel)`).
pub(crate) fn route_for(
    target: Option<&str>,
    delivery: Option<Delivery>,
) -> Result<Route, Refusal> {
    if delivery == Some(Delivery::Foreground) {
        return Ok(Route::ForegroundHid);
    }
    match target.filter(|id| !crate::grant::is_global_target(Some(id))) {
        Some(window) => Ok(Route::BackgroundWindow {
            window: window.to_owned(),
        }),
        None if delivery == Some(Delivery::Background) => Err(UNADDRESSED_BACKGROUND),
        None => Ok(Route::ForegroundHid),
    }
}

/// A background call that names no window.
pub(crate) const UNADDRESSED_BACKGROUND: Refusal =
    Refusal::new(EngineCode::BackgroundUnavailable, Reason::TargetUnknown);

impl Session {
    pub(super) fn select_route(
        &mut self,
        mutation: &mut Mutation<'_>,
        epoch: u64,
    ) -> Option<Escalation> {
        let Ok(Route::BackgroundWindow { window }) = &mutation.route else {
            return None;
        };
        let opened = self.opened.as_ref()?;
        let listing = self.backend.windows(&WindowFilter::default()).ok();
        let Some(info) = listing
            .as_ref()
            .and_then(|l| l.windows.iter().find(|w| w.id == *window))
        else {
            mutation.route = Err(
                if crate::liveness::exited(self.backend.as_ref(), Some(window)).is_some() {
                    crate::liveness::WINDOW_NOT_FOUND
                } else {
                    UNADDRESSED_BACKGROUND
                },
            );
            return None;
        };
        let caps = self.backend.capabilities();
        let toolkit = opened
            .toolkit_routes
            .get(&info.app_key)
            .copied()
            .or_else(|| {
                caps.toolkit_routes
                    .seeded
                    .iter()
                    .find(|r| r.key == info.app_key)
                    .map(|r| r.class)
            });
        let mut facts = self
            .backend
            .window_route_facts(window, &mutation.call.points);
        facts.key_primeable &= opened.key_priming;
        let target = ladder::Window {
            info,
            facts,
            toolkit,
            user_in_sibling: !info.focused
                && user_active_in_target(self.backend.as_ref(), info.identity.pid),
        };
        let control = &mut self.funnel.control;
        control.grant.reconcile(epoch);
        let may_wait = opened.report_mode == ReportMode::Object;
        let authorized = (!target.user_in_sibling || may_wait)
            && matches!(
                control.grant.admit(
                    control.consent.view(),
                    (mutation.method, Some(window)),
                    control.consent.hand()
                ),
                Ok(GrantKind::Human { .. })
            );
        match ladder::decide(
            mutation.method,
            mutation.delivery,
            &target,
            &caps,
            authorized,
        ) {
            Ok((route, escalation)) => {
                mutation.route = Ok(route);
                escalation
            }
            Err(refusal) => {
                mutation.route = Err(refusal);
                None
            }
        }
    }
}
