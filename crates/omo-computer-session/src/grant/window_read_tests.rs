//! A window is read exactly where the user lets the agent into its app.

use omo_computer_backend_fake::RecordingSink;
use omo_computer_core::backend::Refusal;
use omo_computer_safety::gate::verdicts::ConsentRefusal;
use serde_json::{json, Value};

use super::handed_tests::{view, Host};
use super::session_tests::{params, session};
use crate::Session;

const NOTES: &str = "1";
const SHOP: &str = "2";

fn window(id: &str, app: &str, pid: u32) -> Value {
    json!({"id": id, "title": app, "app": app, "pid": pid, "x": 0, "y": 0, "width": 100, "height": 100,
        "focused": id == NOTES, "elevated": null})
}

/// Two apps with a window each, and an element of each that was read while both were allowed.
fn started() -> (Session, Host, [String; 2]) {
    let button =
        json!([{"role": "button", "title": "Save", "children": [{"role": "text", "title": "t"}]}]);
    let desktop = json!({
        "object": true,
        "windows": [window(NOTES, "Notes", 41), window(SHOP, "Shop", 42)],
        "ax": {
            NOTES: {"role": "window", "title": "t", "children": button},
            SHOP: {"role": "window", "title": "t", "children": button},
        },
    });
    let mut session = session(&desktop, &RecordingSink::default(), None);
    let host = Host::new(view(&json!({})));
    session.set_consent_source(Box::new(host.clone()));
    session
        .open(params(json!({"reportMode": "object"})))
        .expect("open");
    let refs = [NOTES, SHOP].map(|id| {
        let seen = session
            .observe(params(json!({"target": id})))
            .expect("allowed");
        let tree = seen.tree.expect("a tree");
        let at = tree.find("[ref=").expect("a ref") + 5;
        let rest = &tree[at..];
        rest[..rest.find(']').expect("closed")].to_owned()
    });
    (session, host, refs)
}

/// What each way to read `window` answers: `None` for a read, else the refusal.
fn reads(
    session: &mut Session,
    window: &str,
    reference: &str,
) -> [(&'static str, Option<Refusal>); 6] {
    let target = json!({"target": window});
    let by_ref = json!({"ref": reference});
    let wait = json!({"target": window, "predicate": {"text": "t"}, "timeout": 0});
    session.follow_host();
    [
        (
            "observe",
            session
                .observe(params(target.clone()))
                .err()
                .map(|e| e.refusal),
        ),
        ("capture", session.capture(params(target)).err()),
        (
            "node",
            session
                .ax_node(params(by_ref.clone()))
                .err()
                .map(|e| e.refusal),
        ),
        (
            "children",
            session
                .ax_children(params(by_ref.clone()))
                .err()
                .map(|e| e.refusal),
        ),
        (
            "drill",
            session.drill(params(by_ref)).err().map(|e| e.refusal),
        ),
        (
            "wait",
            session.wait_for(params(wait)).err().map(|e| e.refusal),
        ),
    ]
}

#[test]
fn a_window_is_read_only_where_its_app_is_allowed() {
    let rows = [
        (
            json!({"apps": {"allow": [], "deny": ["Notes"]}}),
            ConsentRefusal::DeniedApp,
        ),
        (json!({"scope": ["Shop"]}), ConsentRefusal::AppScope),
    ];
    for (changes, refusal) in rows {
        let (mut session, host, [notes, shop]) = started();
        host.write(Ok(view(&changes)));
        for (read, answer) in reads(&mut session, NOTES, &notes) {
            assert_eq!(answer, Some(refusal.refusal()), "{read} under {changes}");
        }
        for (read, answer) in reads(&mut session, SHOP, &shop) {
            assert_eq!(answer, None, "{read} under {changes}");
        }
    }
}
