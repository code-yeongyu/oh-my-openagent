//! One active host binding. Neither a different call ID nor an implicit AX read starts a cell.
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::observation::Observation;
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
    /// Input stays blocked until a matching observation or a new binding.
    ///
    /// `window` is the target an observation can name; `None` marks a committed call on no
    /// window, which only a new binding or a new session can resume. `snapshot` is the fresh AX
    /// read taken when an `Ok` report stopped a window target. `ActionReport` cannot carry that
    /// packet: its `observation` member is the fixed `UntrustedText` marker and `evidence[]`
    /// accepts only typed read-backs (`suspected_noop` rejects observation entries), so the read
    /// travels in `detail["observation"]` of the next `ControlRequired{needs_observe}` refusal,
    /// the contract an eligible error uses.
    Stopped {
        window: Option<String>,
        snapshot: Option<Box<Observation>>,
    },
}

impl Cell {
    pub(super) fn blocked(&self) -> Option<Refusal> {
        matches!(self, Self::Stopped { .. }).then_some(Refusal::new(
            EngineCode::ControlRequired,
            Reason::NeedsObserve,
        ))
    }

    pub(super) fn snapshot(&self) -> Option<&Observation> {
        match self {
            Self::Stopped { snapshot, .. } => snapshot.as_deref(),
            Self::Ready => None,
        }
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
        if matches!(
            &self.funnel.cell,
            Cell::Stopped { window: Some(window), .. } if window == target
        ) {
            self.funnel.cell = Cell::Ready;
        }
    }

    /// A new binding or a new session starts a fresh cell.
    pub(crate) fn reset_cell(&mut self) {
        self.funnel.cell = Cell::Ready;
    }

    pub(crate) fn missing_point(&mut self, target: Option<&str>) -> Refused {
        if let Some(blocked) = self.funnel.cell.blocked() {
            return blocked.into();
        }
        // A target-less missing-point refusal sent nothing and names no window an observation
        // could clear; latching `Stopped(None)` here would wedge the session.
        if self.object_cell() && target.is_some() {
            self.funnel.cell = Cell::Stopped {
                window: target.map(str::to_owned),
                snapshot: None,
            };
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
        sent: bool,
    ) -> Result<ExecReply, Refused> {
        if self.funnel.cell.blocked().is_some() || !self.object_cell() {
            return result;
        }
        let report_stops = match &result {
            Ok(ExecReply(Some(report))) => stops(report.effect(), report.disposition().delivery()),
            Ok(ExecReply(None)) | Err(_) => false,
        };
        if matches!(&result, Ok(_)) && !report_stops {
            return result;
        }
        // A pre-send refusal on a target-less call sent nothing and has no window an observation
        // can name; latching `Stopped(None)` would wedge the session until a new binding.
        if result.is_err() && target.is_none() && !sent {
            return result;
        }
        let snapshot = report_stops
            .then(|| target.and_then(|window| self.fresh_snapshot(window)))
            .flatten()
            .map(Box::new);
        self.funnel.cell = Cell::Stopped {
            window: target.map(str::to_owned),
            snapshot,
        };
        if let (Some(window), Err(error)) = (target, &mut result) {
            self.attach_snapshot(window, error);
        }
        result
    }

    // Only enrich known post-gate errors and Ok stops. Do not read past consent, stop or secure
    // refusals. Never replace the original error or its unsafe retry disposition.
    fn fresh_snapshot(&mut self, window: &str) -> Option<Observation> {
        if self.guard.latch().is_some()
            || self
                .funnel
                .secure
                .secure(self.backend.as_ref(), Some(window))
        {
            return None;
        }
        let reader = self.backend.ax_reader()?;
        match observe(&mut self.refs, reader, &Request::of(window)) {
            Ok(packet) => Some(packet),
            Err(_) => None,
        }
    }

    fn attach_snapshot(&mut self, window: &str, error: &mut Refused) {
        if !matches!(
            error.refusal.code,
            EngineCode::InvalidCoordinateFrame | EngineCode::InputFailed
        ) {
            return;
        }
        let Some(packet) = self.fresh_snapshot(window) else {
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
