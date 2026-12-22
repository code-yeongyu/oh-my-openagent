//! Accessibility writes through a session over the assembled backend, and the consent they need: whose
//! code it is that they reach.

use omo_computer_core::ax::AxActor;
use omo_computer_core::backend::Backend;
use omo_computer_core::error::Reason;
use omo_computer_core::listing::Placement;
use omo_computer_core::report::{ActionReport, Disposition, Effect};
use omo_computer_session::consent::{AppTarget, BoundIdentity};
use omo_computer_session::{Refused, Session};
use serde_json::{json, Value};
use tempfile::TempDir;

use super::kit::{assembled, Fake, Mac, PID, WINDOW};
use super::stop::{engine_on, params};
use crate::ax::seam::{Attributes, Element};
use crate::ax::tests::kit::{node, FakeAx, Takes};
use crate::backend::Pieces;
use crate::signature::Signature;

const SAVE: Element = 101;
const FIELD: Element = 102;
const POPUP: Element = 103;
const BLUE: Element = 201;

pub(super) fn named(role: &str, title: &str, value: Option<&str>) -> Attributes {
    Attributes {
        title: Some(title.to_owned()),
        value: value.map(str::to_owned),
        ..node(role)
    }
}

/// The window has a button, a text field and a popup button.
fn form(ax: &mut FakeAx) {
    ax.add(100, node("AXWindow"), vec![SAVE, FIELD, POPUP]);
    ax.add(SAVE, named("AXButton", "Save", None), Vec::new());
    ax.add(FIELD, named("AXTextField", "Amount", Some("1")), Vec::new());
    ax.option(BLUE, "Blue");
    ax.option(BLUE + 1, "Red");
    ax.add(104, node("AXMenu"), vec![BLUE, BLUE + 1]);
    ax.popup(POPUP, vec![104], Takes::Now);
}

pub(super) fn working(change: impl FnOnce(&Mac, &mut Pieces<Fake>)) -> (Session, Mac, TempDir) {
    consenting(json!({ "stopHotkey": null }), change)
}

fn consenting(
    consent: Value,
    change: impl FnOnce(&Mac, &mut Pieces<Fake>),
) -> (Session, Mac, TempDir) {
    let home = tempfile::tempdir().expect("home");
    let (mut session, mac) = engine_on(consent, &home, change);
    session.stop_path_start(params(json!({})));
    (session, mac, home)
}

fn tree(session: &mut Session) -> String {
    let read = session.observe(params(json!({ "target": WINDOW.to_string() })));
    read.expect("observed").tree.expect("a tree")
}

/// The ref of the line that holds `label`.
fn reference(session: &mut Session, label: &str) -> String {
    let tree = tree(session);
    let line = tree.lines().find(|line| line.contains(label));
    let line = line.unwrap_or_else(|| panic!("no {label} in {tree}"));
    let (_, rest) = line.split_once("[ref=").expect("a ref");
    rest.split_once(']').expect("closed").0.to_owned()
}

fn set(session: &mut Session, label: &str, value: &str) -> Result<ActionReport, Refused> {
    let reference = reference(session, label);
    let set = session.set_value(params(json!({ "ref": reference, "value": value })));
    set.map(|reply| reply.0.expect("a report"))
}

fn press(session: &mut Session, label: &str) -> Result<ActionReport, Refused> {
    let reference = reference(session, label);
    let done = session.perform_action(params(json!({ "ref": reference, "action": "press" })));
    done.map(|reply| reply.0.expect("a report"))
}

pub(super) fn why(refused: &Refused) -> (&'static str, Option<Reason>) {
    (refused.refusal.code.wire(), refused.refusal.reason)
}

#[test]
fn a_value_is_written_and_the_session_reads_what_the_control_shows() {
    let confirmed = (Effect::Confirmed, Disposition::DELIVERED_VERIFIED);
    for is_unanswered in [false, true] {
        let (mut session, _mac, _home) = working(|_, parts| {
            form(&mut parts.ax);
            if is_unanswered {
                parts.ax.unanswered.push(FIELD);
            }
        });
        let report = set(&mut session, "Amount", "1234").expect("written");
        assert_eq!((report.effect(), report.disposition()), confirmed);
        assert!(tree(&mut session).contains("1234"));
    }
}

#[test]
fn a_popup_takes_the_option_of_that_title_and_nothing_else() {
    let (mut session, _mac, _home) = working(|_, parts| form(&mut parts.ax));
    let report = set(&mut session, "before", "Red").expect("chosen");
    assert_eq!(report.effect(), Effect::Confirmed);
    let refused = set(&mut session, "Red", "Green").expect_err("no such option");
    assert_eq!(why(&refused), ("InvalidTarget", None));

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.unanswered.push(BLUE);
    });
    let report = set(&mut session, "before", "Blue").expect("the popup decides");
    assert_eq!(report.effect(), Effect::Confirmed);

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.popup(POPUP, vec![104], Takes::Never);
    });
    let report = set(&mut session, "before", "Red").expect("pressed");
    assert_eq!(
        (report.effect(), report.disposition()),
        (Effect::Unverifiable, Disposition::UNCERTAIN_UNSAFE),
        "the option was pressed and the popup never showed it"
    );
}

#[test]
fn an_action_is_performed_on_the_element_and_an_unanswered_one_is_unconfirmed() {
    let (mut session, _mac, _home) = working(|_, parts| form(&mut parts.ax));
    let report = press(&mut session, "Blue").expect("pressed");
    assert_eq!(report.effect(), Effect::Unverifiable);
    assert!(!tree(&mut session).contains("before"), "the popup took it");

    let (mut session, _mac, _home) = working(|_, parts| {
        form(&mut parts.ax);
        parts.ax.unanswered.push(SAVE);
    });
    let refused = press(&mut session, "Save").expect_err("no answer");
    assert_eq!(why(&refused), ("AxUnconfirmed", None));

    let (mut backend, _guard, _mac) = assembled(Placement::Current);
    let root = backend.ax_reader().expect("a reader").root("0");
    root.expect_err("no such window");
    let actor: &mut dyn AxActor = backend.ax_actor().expect("an actor");
    let gone = omo_computer_core::ax::AxHandle(77);
    let stale = actor.set_value(gone, "x").expect_err("no such element");
    assert_eq!(stale.code.wire(), "StaleRef");
}

const SIGNED: Signature = signed(7);

const fn signed(byte: u8) -> Signature {
    Signature::Signed {
        cdhash: [byte; 20],
        team: None,
    }
}

fn runs(mac: &Mac, signature: &Signature) {
    let mut signatures = mac.signatures.lock().expect("signatures");
    signatures.insert(PID, signature.clone());
}

/// The user's approval of the app while it ran the code of [`SIGNED`].
fn approved() -> Value {
    json!({
        "appKey": format!("com.example.app{PID}"),
        "path": format!("/Applications/App{PID}"),
        "identity": SIGNED.identity(),
    })
}

#[test]
fn a_code_identity_is_the_running_processs_own_and_only_while_it_holds() {
    let (backend, _guard, mac) = assembled(Placement::Current);
    for (signature, is_known) in [
        (SIGNED, true),
        (Signature::Unsigned, false),
        (Signature::Broken, false),
        (Signature::Unreadable, false),
    ] {
        runs(&mac, &signature);
        assert_eq!(
            backend.code_identity(PID).is_some(),
            is_known,
            "{signature:?}"
        );
    }
    runs(&mac, &SIGNED);
    mac.starts.lock().expect("starts").clear();
    assert_eq!(backend.code_identity(PID), None, "the process is gone");
}

/// Consent that was given to signed code admits that code, not another one at the same path.
#[test]
fn consent_for_signed_code_does_not_admit_changed_unsigned_or_unreadable_code() {
    let consent = json!({ "stopHotkey": null, "apps": { "allow": [approved()] } });
    for (signature, is_admitted) in [
        (SIGNED, true),
        (signed(8), false),
        (Signature::Unsigned, false),
        (Signature::Unreadable, false),
    ] {
        let (mut session, _mac, _home) = consenting(consent.clone(), |mac, parts| {
            form(&mut parts.ax);
            runs(mac, &signature);
        });
        match press(&mut session, "Save") {
            Ok(_) => assert!(is_admitted, "{signature:?}"),
            Err(refused) => {
                let changed = ("ControlRequired", Some(Reason::IdentityChanged));
                assert_eq!(why(&refused), changed, "{signature:?}");
                assert!(!is_admitted, "{signature:?}");
            }
        }
    }
}

fn handle(session: &mut Session) -> Result<String, Refused> {
    let named = json!({ "name": format!("com.example.app{PID}") });
    session.get_app(params(named)).map(|app| app.id)
}

fn press_through(session: &mut Session, handle: &str) -> Result<ActionReport, Refused> {
    session.bind_target(Some(&mut handle.to_owned()))?;
    press(session, "Save")
}

/// Code that a running app adds to itself ends its signature, and the kernel may once not answer.
const LATER: [Signature; 3] = [
    Signature::Broken,
    Signature::Unreadable,
    Signature::Unsigned,
];

#[test]
fn a_signature_that_changes_between_two_calls_ends_what_was_allowed_to_the_code_and_says_so() {
    for (apps, is_bound) in [(json!({ "allow": [approved()] }), true), (json!({}), false)] {
        let consent = json!({ "stopHotkey": null, "apps": apps });
        let (mut session, mac, _home) = consenting(consent, |mac, parts| {
            form(&mut parts.ax);
            runs(mac, &SIGNED);
        });
        let app = handle(&mut session).expect("a handle");
        press_through(&mut session, &app).expect("the code the user allowed");
        for signature in &LATER {
            runs(&mac, signature);
            let answer = press_through(&mut session, &app).map_err(|refused| why(&refused));
            let changed = ("ControlRequired", Some(Reason::IdentityChanged));
            if is_bound {
                assert_eq!(answer.expect_err("changed"), changed, "{signature:?}");
            } else {
                answer.expect("nothing was bound to the code");
            }
        }
        runs(&mac, &SIGNED);
        press_through(&mut session, &app).expect("one failed read ends no handle");
    }
}

#[test]
fn a_stop_holds_while_the_signature_changes_and_through_an_update() {
    let (mut session, mac, _home) = consenting(json!({ "stopHotkey": null }), |mac, parts| {
        form(&mut parts.ax);
        runs(mac, &SIGNED);
    });
    let app = handle(&mut session).expect("a handle");
    session.stop_app(&AppTarget {
        app_key: format!("com.example.app{PID}"),
        bound: BoundIdentity::new(Some(format!("/Applications/App{PID}")), SIGNED.identity()),
    });
    let stopped = ("ControlRequired", Some(Reason::UserStopped));
    for signature in LATER.iter().chain([&SIGNED, &signed(8)]) {
        runs(&mac, signature);
        let refused = press(&mut session, "Save").expect_err("stopped");
        assert_eq!(why(&refused), stopped, "{signature:?}");
        assert_eq!(why(&handle(&mut session).expect_err("stopped")), stopped);
    }
    session.user_message();
    let ended = press_through(&mut session, &app).expect_err("of before the stop");
    assert_eq!(
        why(&ended),
        ("ControlRequired", Some(Reason::AuthorityChanged))
    );
    press(&mut session, "Save").expect("the user wrote again");
}
