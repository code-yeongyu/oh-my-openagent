//! QA-only content-free evidence bridge for T3. This is cfg(test) and never ships.
use super::{fake, object_session, params, FramedClick};
use crate::grant::LeaseHook;
use crate::presence::LeaseEnd;
use omo_computer_backend_fake::FakeClock;
use omo_computer_core::backend::Backend;
use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, Mutex};

const MAX_EVENTS: usize = 64;
const BOUNDED_LIFETIME_MS: u64 = 120_000;

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ObservedEvent {
    #[serde(rename = "route")]
    Route {
        #[serde(rename = "source")]
        source: &'static str,
        route: &'static str,
        outcome: &'static str,
        escalation: &'static str,
        #[serde(rename = "atMs")]
        at_ms: u64,
        #[serde(rename = "leaseOrdinal", skip_serializing_if = "Option::is_none")]
        lease_ordinal: Option<u64>,
    },
    #[serde(rename = "lease_start")]
    LeaseStart {
        source: &'static str,
        #[serde(rename = "leaseOrdinal")]
        lease_ordinal: u64,
        #[serde(rename = "atMs")]
        at_ms: u64,
    },
    #[serde(rename = "lease_end")]
    LeaseEnd {
        source: &'static str,
        #[serde(rename = "leaseOrdinal")]
        lease_ordinal: u64,
        state: &'static str,
        reason: &'static str,
        #[serde(rename = "atMs")]
        at_ms: u64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RequestedRoute {
    Background,
    Foreground,
}

struct ObservationState {
    events: Vec<ObservedEvent>,
    pending_end: Vec<LeaseEnd>,
    active: Option<u64>,
    next_ordinal: u64,
    max_events: usize,
    first_at_ms: Option<u64>,
    bounded_lifetime_ms: u64,
}

impl Default for ObservationState {
    fn default() -> Self {
        Self {
            events: Vec::new(),
            pending_end: Vec::new(),
            active: None,
            next_ordinal: 0,
            max_events: MAX_EVENTS,
            first_at_ms: Some(0),
            bounded_lifetime_ms: BOUNDED_LIFETIME_MS,
        }
    }
}

fn event_at_ms(event: &ObservedEvent) -> u64 {
    match event {
        ObservedEvent::Route { at_ms, .. }
        | ObservedEvent::LeaseStart { at_ms, .. }
        | ObservedEvent::LeaseEnd { at_ms, .. } => *at_ms,
    }
}

/// The producer boundary is the last point at which an observation may be accepted.
/// Reject before mutating `events`, so an overrun can never appear in a receipt.
fn record_event(state: &mut ObservationState, event: ObservedEvent) -> Result<(), &'static str> {
    if state.events.len() >= state.max_events {
        return Err("observation buffer overflow");
    }
    let at_ms = event_at_ms(&event);
    let first_at_ms = state.first_at_ms.unwrap_or(at_ms);
    if at_ms < first_at_ms || at_ms - first_at_ms > state.bounded_lifetime_ms {
        return Err("observation beyond bounded lifetime");
    }
    state.events.push(event);
    Ok(())
}

#[derive(Clone)]
struct RecordingHook(Arc<Mutex<ObservationState>>);
impl LeaseHook for RecordingHook {
    fn lease_ended(&mut self, _backend: &mut dyn Backend, why: LeaseEnd) {
        self.0.lock().expect("observer lock").pending_end.push(why);
    }
}

fn observe_transition<T>(
    session: &mut crate::Session,
    clock: &FakeClock,
    state: &Arc<Mutex<ObservationState>>,
    action: impl FnOnce(&mut crate::Session) -> T,
) -> T {
    let before = state.lock().expect("observer lock").active.is_some();
    let result = action(session);
    let after = session.holds_lease();
    let mut state = state.lock().expect("observer lock");
    if !before && after {
        state.next_ordinal += 1;
        let ordinal = state.next_ordinal;
        state.active = Some(ordinal);
        record_event(
            &mut state,
            ObservedEvent::LeaseStart {
                source: "rust-fake-session",
                lease_ordinal: ordinal,
                at_ms: clock.now_ms(),
            },
        )
        .expect("bounded observation buffer");
    }
    if before && !after {
        let ordinal = state
            .active
            .take()
            .expect("owned lease ended without observed start");
        let why = state
            .pending_end
            .pop()
            .expect("owned lease ended without hook observation");
        let (state_name, reason) = match why {
            LeaseEnd::Idle => ("expired", "expired"),
            LeaseEnd::Release => ("active", "released"),
            _ => panic!("unexpected lease end in T3 bridge: {why:?}"),
        };
        record_event(
            &mut state,
            ObservedEvent::LeaseEnd {
                source: "rust-fake-session",
                lease_ordinal: ordinal,
                state: state_name,
                reason,
                at_ms: clock.now_ms(),
            },
        )
        .expect("bounded observation buffer");
    }
    result
}

fn record_click_result<T>(
    state: &Arc<Mutex<ObservationState>>,
    clock: &FakeClock,
    delivery: RequestedRoute,
    result: &Result<T, crate::Refused>,
) {
    let mut state = state.lock().expect("observer lock");
    let route = if delivery == RequestedRoute::Foreground {
        "foreground"
    } else {
        "background"
    };
    let delivered = result.is_ok();
    let lease_ordinal = if delivered && route == "foreground" {
        state.active
    } else {
        None
    };
    let escalation = if lease_ordinal.is_some() {
        "foreground_lease"
    } else {
        "none"
    };
    let outcome = if delivered { "delivered" } else { "refused" };
    record_event(
        &mut state,
        ObservedEvent::Route {
            source: "rust-fake-session",
            route,
            outcome,
            escalation,
            at_ms: clock.now_ms(),
            lease_ordinal,
        },
    )
    .expect("bounded observation buffer");
}

fn evidence(state: &Arc<Mutex<ObservationState>>) -> serde_json::Value {
    let state = state.lock().expect("observer lock");
    json!({"schema":"omo-computer-session-evidence/1", "sessionOrdinal":1, "boundedLifetimeMs":120000, "events": state.events})
}

#[test]
fn t3_observation_buffer_overflow_fails_explicitly() {
    let mut state = ObservationState {
        max_events: 1,
        ..ObservationState::default()
    };
    let event = ObservedEvent::Route {
        source: "rust-fake-session",
        route: "background",
        outcome: "delivered",
        escalation: "none",
        at_ms: 0,
        lease_ordinal: None,
    };
    assert!(record_event(&mut state, event).is_ok());
    let event = ObservedEvent::Route {
        source: "rust-fake-session",
        route: "background",
        outcome: "delivered",
        escalation: "none",
        at_ms: 1,
        lease_ordinal: None,
    };
    assert_eq!(
        record_event(&mut state, event),
        Err("observation buffer overflow")
    );
    assert_eq!(state.events.len(), 1);
}

#[test]
fn t3_lifetime_boundary_is_inclusive_and_overrun_is_rejected_before_append() {
    let mut state = ObservationState {
        bounded_lifetime_ms: 120_000,
        ..ObservationState::default()
    };
    let at_boundary = ObservedEvent::Route {
        source: "rust-fake-session",
        route: "background",
        outcome: "delivered",
        escalation: "none",
        at_ms: 120_000,
        lease_ordinal: None,
    };
    assert!(record_event(&mut state, at_boundary).is_ok());
    assert_eq!(state.events.len(), 1);

    let overrun = ObservedEvent::Route {
        source: "rust-fake-session",
        route: "background",
        outcome: "delivered",
        escalation: "none",
        at_ms: 120_001,
        lease_ordinal: None,
    };
    assert_eq!(
        record_event(&mut state, overrun),
        Err("observation beyond bounded lifetime")
    );
    assert_eq!(state.events.len(), 1, "overrun must not append to receipt");
}

#[test]
fn t3_content_free_evidence_bridge() {
    let (backend, _sink) = fake("");
    let clock = backend.clock();
    let state = Arc::new(Mutex::new(ObservationState::default()));
    let mut session = crate::Session::new(Box::new(backend));
    session
        .open(params(
            json!({"reportMode":"object", "settings":{"pause_ceiling_ms":1000}}),
        ))
        .expect("open");
    session.stop_path_start(params(json!({})));
    session.set_lease_hook(Box::new(RecordingHook(state.clone())));

    let background = session.framed_click(None);
    record_click_result(&state, &clock, RequestedRoute::Background, &background);

    session.control_grant(params(json!({"reason":"test"})));
    let acquired = observe_transition(&mut session, &clock, &state, |s| s.control_acquire());
    assert!(
        acquired.is_ok(),
        "foreground lease acquisition must be real"
    );
    let foreground = session.framed_click(Some("foreground"));
    assert!(foreground.is_ok());
    record_click_result(&state, &clock, RequestedRoute::Foreground, &foreground);
    observe_transition(&mut session, &clock, &state, |s| s.control_release());

    session.control_grant(params(json!({"reason":"expiry"})));
    assert!(observe_transition(&mut session, &clock, &state, |s| s.control_acquire()).is_ok());
    clock.advance(118850);
    observe_transition(&mut session, &clock, &state, |s| s.holds_lease());

    let (backend, _sink) = fake("");
    let clock = backend.clock();
    let state_refusal = Arc::new(Mutex::new(ObservationState::default()));
    let mut refused_session = object_session(Box::new(backend));
    refused_session.set_lease_hook(Box::new(RecordingHook(state_refusal.clone())));
    let refused = refused_session.click(params(
        json!({"target":"101","x":10,"y":10,"delivery":"foreground"}),
    ));
    assert!(
        refused.is_err(),
        "foreground route without grant must refuse"
    );
    record_click_result(&state_refusal, &clock, RequestedRoute::Foreground, &refused);
    assert!(state_refusal
        .lock()
        .expect("observer lock")
        .events
        .iter()
        .all(|event| !matches!(
            event,
            ObservedEvent::LeaseStart { .. } | ObservedEvent::LeaseEnd { .. }
        )));

    println!("T3_EVIDENCE={}", evidence(&state));
    println!("T3_REFUSAL_EVIDENCE={}", evidence(&state_refusal));
}
