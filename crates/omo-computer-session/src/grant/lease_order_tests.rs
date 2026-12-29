//! What the host can never give a lease is refused before the user is asked for the grant.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use omo_computer_backend_fake::{FakeBackend, FakeClock, RecordingSink, StopPathScript};
use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, InputGuard};
use omo_computer_core::backend::BackendResult;
use omo_computer_core::paths::Roots;
use serde_json::{json, Value};

use super::input_guard_tests::Unguarded;
use super::session_tests::{params, reason, scenario};
use crate::{Refused, Session};

type Told = Option<(&'static str, Option<&'static str>)>;

const ASKED: Told = Some(("ControlRequired", None));
const NO_GUARD: Told = Some(("StopPathUnavailable", Some("no_listener")));
const NO_SURFACE: Told = Some(("ControlRequired", Some("no_presence_surface")));

/// A guard the user never touches.
struct Quiet;

impl InputGuard for Quiet {
    fn arm(&mut self, _policy: GuardPolicy) -> BackendResult<()> {
        Ok(())
    }

    fn poll(&mut self) -> BackendResult<Option<GuardSignal>> {
        Ok(None)
    }

    fn disarm(&mut self) -> Option<GuardSignal> {
        None
    }
}

struct Host {
    s: Session,
    sink: RecordingSink,
    faded: Arc<AtomicBool>,
    _roots: tempfile::TempDir,
}

/// A host that is not the fake by name, with the stop chord armed and no grant.
fn host(guard: bool, extra: &Value) -> Host {
    let sink = RecordingSink::default();
    let fake = FakeBackend::with_parts(scenario(extra), FakeClock::default(), sink.clone())
        .with_stop_path(StopPathScript::Live);
    let dir = tempfile::tempdir().expect("directories");
    let roots = Roots {
        state: dir.path().join("state"),
        runtime: dir.path().join("run"),
    };
    let faded = Arc::default();
    let backend = Unguarded {
        fake,
        faded: Arc::clone(&faded),
    };
    let mut s = Session::for_roots(Box::new(backend), &roots);
    if guard {
        s.set_input_guard(Box::new(Quiet));
    }
    s.open(params(json!({}))).expect("open");
    s.stop_path_start(params(json!({})));
    Host {
        s,
        sink,
        faded,
        _roots: dir,
    }
}

impl Host {
    fn type_text(&mut self) -> Result<(), Refused> {
        let call = json!({ "target": "desktop", "text": "a" });
        self.s.type_text(params(call)).map(|_| ())
    }

    /// A window can only be asked for the foreground by name.
    fn hover(&mut self, delivery: Option<&str>) -> Result<(), Refused> {
        let mut call = json!({ "target": "1", "x": 5, "y": 5 });
        if let Some(delivery) = delivery {
            call["delivery"] = json!(delivery);
        }
        self.s.move_pointer(params(call)).map(|_| ())
    }

    fn grant(&mut self) {
        self.s.control_grant(params(json!({ "reason": "test" })));
    }
}

#[test]
fn what_the_host_lacks_is_said_before_the_user_is_asked() {
    let no_surface = json!({ "presence_surface": false });
    for (guard, extra, told) in [
        (false, json!({}), NO_GUARD),
        (false, no_surface.clone(), NO_GUARD),
        (true, no_surface, NO_SURFACE),
        (true, json!({}), ASKED),
    ] {
        let mut host = host(guard, &extra);
        assert_eq!(reason(&host.type_text()), told, "{guard} {extra}");
        let hover = host.hover(Some("foreground"));
        assert_eq!(reason(&hover), told, "{guard} {extra}");
        assert!(host.sink.is_empty(), "{:?}", host.sink.lines());
    }
}

/// Asked for by name, the lease is refused in the same order.
#[test]
fn acquiring_says_what_the_host_lacks_before_the_user_is_asked() {
    for (guard, extra, told) in [
        (false, json!({}), NO_GUARD),
        (true, json!({ "presence_surface": false }), NO_SURFACE),
        (true, json!({}), ASKED),
    ] {
        let mut host = host(guard, &extra);
        let refused = host.s.control_acquire();
        assert_eq!(reason(&refused), told, "{guard} {extra}");
        assert_eq!(refused.expect_err("refused").detail, None);
        assert!(!host.s.holds_lease());
        assert!(host.sink.is_empty(), "{:?}", host.sink.lines());
    }
    let mut host = host(true, &json!({}));
    host.grant();
    host.s.control_acquire().expect("the grant takes the lease");
    assert!(host.s.holds_lease());
}

#[test]
fn a_held_lease_goes_on_until_the_consent_is_taken_back() {
    let mut host = host(true, &json!({}));
    host.grant();
    host.type_text().expect("the grant takes the lease");
    host.faded.store(true, Ordering::SeqCst);
    host.type_text().expect("a held lease needs no new surface");
    host.s.funnel.control.grant.revoke();
    assert!(host.s.holds_lease());
    assert_eq!(reason(&host.type_text()), ASKED);
}

/// A window hover has no background route: only a host that can hold a lease names the way to one.
#[test]
fn a_refused_background_route_names_the_prompt_only_where_it_leads_somewhere() {
    let acquire = json!({ "nextCall": "computer.control.acquire({ reason })" });
    for (guard, extra, next) in [
        (false, json!({}), None),
        (true, json!({ "presence_surface": false }), None),
        (true, json!({}), Some(acquire)),
    ] {
        let mut host = host(guard, &extra);
        let refused = host.hover(None).expect_err("no route");
        assert_eq!(refused.refusal.code.wire(), "BackgroundUnavailable");
        assert_eq!(refused.detail.map(|next| *next), next, "{guard} {extra}");
    }
}
