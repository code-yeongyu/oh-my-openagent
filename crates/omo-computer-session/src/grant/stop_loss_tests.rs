//! The stop listener is lost while a call is sending: nobody would hear the user, so the call ends at
//! the first unit after the loss is known.
use omo_computer_backend_fake::{FakeBackend, FakeClock, RecordingSink, StopPathScript};
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::backend::{Delivered, Refusal};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::report::Disposition;
use omo_computer_core::results::ExecReply;
use omo_computer_safety::{Clock, Guard, MemoryMarker, StopPolicy, Supervisor, Transport};
use serde_json::json;

use super::input_guard_rig::{spaces, Rig};
use super::origin_tests::visit;
use super::session_tests::{capture, params, reason, scenario};
use crate::{Refused, Session};

const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);
const GONE: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
const FOR_GOOD: u32 = u32::MAX;

fn rig() -> Rig {
    Rig::new(
        scenario(&spaces(json!({"typing_unit_ms": 10}))),
        json!({"reportMode": "object"}),
    )
}

fn click_often(s: &mut Session, target: &str) -> Result<ExecReply, Refused> {
    capture(s, target);
    s.click(params(
        json!({"target": target, "x": 5, "y": 5, "count": 255}),
    ))
}

fn type_text(s: &mut Session, target: &str) -> Result<ExecReply, Refused> {
    s.type_text(params(json!({"target": target, "text": "abcdefgh"})))
}

type Call = fn(&mut Session, &str) -> Result<ExecReply, Refused>;

/// A click is a move and then a button that goes down and up, so two units leave the button down.
const CALLS: [(Call, u32, u32); 2] = [(click_often, 2, 511), (type_text, 3, 8)];

#[test]
fn a_running_call_ends_at_the_first_unit_after_the_loss_with_the_refusal_of_a_new_one() {
    for (call, after, of) in CALLS {
        for (lost, reads) in [(DEAF, "deaf"), (GONE, "heartbeat_stale")] {
            for target in ["1", "desktop"] {
                let mut rig = rig();
                let before = rig.fake.origin().expect("origin");
                if target == "desktop" {
                    visit(&mut rig.s).expect("the lease moves the desktop");
                }
                let name = format!("{target} {reads} {of}");
                rig.fake.lose_stop_listener(after, FOR_GOOD, lost.clone());
                let ended = call(&mut rig.s, target);
                let unavailable = Some(("StopPathUnavailable", Some(reads)));
                assert_eq!(reason(&ended), unavailable, "{name}");
                let ended = ended.expect_err("ended");
                let sent = Delivered { count: after, of };
                assert_eq!(ended.stamps.delivered, Some(sent), "{name}");
                assert_eq!(ended.interrupted, Some(Disposition::UNCERTAIN_UNSAFE));
                let down = |line: &&String| line.ends_with("button left down=true");
                let up = |line: &&String| line.ends_with("button left down=false");
                let lines = rig.sink.lines();
                assert_eq!(
                    lines.iter().filter(down).count(),
                    lines.iter().filter(up).count(),
                    "{name}"
                );
                rig.s.call_over();
                assert!(!rig.s.holds_lease(), "{name}");
                assert_eq!(rig.count("presence show"), rig.count("presence hide"));
                if target == "desktop" {
                    assert_eq!(rig.fake.origin().expect("origin"), before, "{name}");
                }
                let mut rig = rig.next_cell("next");
                assert_eq!(reason(&call(&mut rig.s, target)), unavailable, "{name}");
            }
        }
    }
}

/// The listener hears again before the backend is back from the text. In between it did not, and
/// nobody can say that the user did not press.
#[test]
fn a_loss_that_was_known_ends_the_text_although_the_listener_hears_again() {
    let mut rig = rig();
    rig.fake.lose_stop_listener(3, 1, DEAF);
    let ended = type_text(&mut rig.s, "1");
    let deaf = Some(("StopPathUnavailable", Some("deaf")));
    assert_eq!(reason(&ended), deaf);
    let mut rig = rig.next_cell("next");
    type_text(&mut rig.s, "1").expect("the listener hears");
}

/// The fake desktop's time, which a text moves on.
struct Desktop(FakeClock);

impl Clock for Desktop {
    fn now_ms(&self) -> u64 {
        self.0.now_ms()
    }
}

/// The host relays the stop. Its heartbeats wait behind the running call, so their silence says nothing.
#[test]
fn a_call_admitted_on_the_hosts_relay_runs_whole_with_and_without_a_listener() {
    for script in [StopPathScript::None, StopPathScript::Live] {
        let sink = RecordingSink::default();
        let slow = scenario(&json!({"typing_unit_ms": 1000}));
        let backend = FakeBackend::with_parts(slow, FakeClock::default(), sink.clone())
            .with_stop_path(script);
        let fake = backend.handle();
        let guard = Guard::new(
            Supervisor::new(
                Box::new(MemoryMarker::default()),
                StopPolicy::default_for(Transport::Local),
            ),
            Box::new(omo_computer_safety::guard::OwnProcess::default()),
            Box::new(Desktop(fake.clock())),
        );
        let mut s = Session::with_guard(Box::new(backend), guard);
        let open = json!({"reportMode": "object", "allowHostRelayOnlyStop": true});
        s.open(params(open)).expect("open");
        s.stop_path_start(params(json!({})));
        s.stop_path_heartbeat();
        fake.lose_stop_listener(3, FOR_GOOD, GONE);
        type_text(&mut s, "1").unwrap_or_else(|ended| panic!("{script:?}: {ended:?}"));
        assert!(fake.clock().now_ms() >= 7000, "far past a fresh heartbeat");
        assert_eq!(
            reason(&type_text(&mut s, "1")),
            Some(("StopPathUnavailable", Some("heartbeat_stale"))),
            "a new call asks for a fresh one"
        );
    }
}
