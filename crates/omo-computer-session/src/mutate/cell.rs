//! One active host binding. Neither a different call ID nor an implicit AX read starts a cell.
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::ReportMode;
use omo_computer_core::report::{Delivery, Effect};
use omo_computer_core::results::ExecReply;
use serde_json::json;

use super::Refused;
use crate::observe::{observe, Request};
use crate::Session;

#[derive(Default)]
pub(super) enum Cell {
    #[default]
    Ready,
    // Without a window there is no matching observation. Only a new binding can resume.
    Stopped(Option<String>),
}

impl Cell {
    pub(super) fn blocked(&self) -> Option<Refusal> {
        matches!(self, Self::Stopped(_)).then_some(Refusal::new(
            EngineCode::ControlRequired,
            Reason::NeedsObserve,
        ))
    }
}

fn stops(effect: Effect, delivery: Delivery) -> bool {
    matches!(
        effect,
        Effect::Refused | Effect::Partial | Effect::SuspectedNoop
    ) || matches!(
        delivery,
        Delivery::DeliveryUncertain | Delivery::Unknown | Delivery::NotDelivered
    )
}

impl Session {
    pub(crate) fn observed_target(&mut self, target: &str) {
        if matches!(&self.funnel.cell, Cell::Stopped(Some(window)) if window == target) {
            self.funnel.cell = Cell::Ready;
        }
    }

    pub(crate) fn missing_point(&mut self, target: Option<&str>) -> Refused {
        if let Some(blocked) = self.funnel.cell.blocked() {
            return blocked.into();
        }
        if self.object_cell() {
            self.funnel.cell = Cell::Stopped(target.map(str::to_owned));
        }
        crate::session::POINT_REQUIRED.into()
    }

    fn object_cell(&self) -> bool {
        self.opened
            .as_ref()
            .is_some_and(|open| open.report_mode == ReportMode::Object)
    }

    pub(super) fn cell_result(
        &mut self,
        target: Option<&str>,
        mut result: Result<ExecReply, Refused>,
    ) -> Result<ExecReply, Refused> {
        if self.funnel.cell.blocked().is_some() || !self.object_cell() {
            return result;
        }
        if let Ok(ExecReply(Some(report))) = &result {
            if !stops(report.effect(), report.disposition().delivery()) {
                return result;
            }
        }
        self.funnel.cell = Cell::Stopped(target.map(str::to_owned));
        if let (Some(window), Err(error)) = (target, &mut result) {
            self.attach_snapshot(window, error);
        }
        result
    }

    // Only enrich known post-gate errors. Do not read past consent, stop or secure
    // refusals. Never replace the original error or its unsafe retry disposition.
    fn attach_snapshot(&mut self, window: &str, error: &mut Refused) {
        if !matches!(
            error.refusal.code,
            EngineCode::InvalidCoordinateFrame | EngineCode::InputFailed
        ) || self.guard.latch().is_some()
            || self
                .funnel
                .secure
                .secure(self.backend.as_ref(), Some(window))
        {
            return;
        }
        let Some(reader) = self.backend.ax_reader() else {
            return;
        };
        let Ok(packet) = observe(&mut self.refs, reader, &Request::of(window)) else {
            return;
        };
        let detail = error.detail.get_or_insert_with(|| Box::new(json!({})));
        if let Some(fields) = detail.as_object_mut() {
            fields.insert("observation".into(), json!(packet));
        }
    }
}

#[test]
fn stop_effects_are_distinct_from_unverified_delivery() {
    for effect in [Effect::Partial, Effect::Refused, Effect::SuspectedNoop] {
        assert!(stops(effect, Delivery::DeliveredUnverified));
    }
    for delivery in [Delivery::Unknown, Delivery::DeliveryUncertain] {
        assert!(stops(Effect::Unverifiable, delivery));
    }
    assert!(!stops(Effect::Unverifiable, Delivery::DeliveredUnverified));
}
