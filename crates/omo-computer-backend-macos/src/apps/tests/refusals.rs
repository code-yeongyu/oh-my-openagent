//! What is refused before anything is started or pressed.

use omo_computer_core::ax::Slice;
use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_safety::protected::Os;
use omo_computer_session::consent::{AppTarget, BoundIdentity, Consent, ConsentView};

use super::kit::{bundle, item, Mac, APP, EDITOR, NEW, OTHER, USER};
use crate::apps::seam::{AppWindows, AxWindow};
use crate::apps::{answers_applications, open, Failure, Opened, Request};

const fn refused(code: EngineCode, reason: Reason) -> Failure {
    Failure::Refused(Refusal::new(code, reason))
}

const NO_ANSWER: Failure = Failure::Refused(Refusal::bare(EngineCode::AxFailed));
const NAMES_NO_WINDOW: Failure = refused(EngineCode::AxFailed, Reason::AxAnswersApplication);
const NEEDS_USER: Failure = refused(EngineCode::Internal, Reason::LaunchNeedsUser);
const UNREADABLE: Failure = refused(EngineCode::Internal, Reason::WindowsUnsupported);
const AMBIGUOUS: Failure = refused(EngineCode::InvalidTarget, Reason::Ambiguous);
const UNKNOWN: Failure = refused(EngineCode::InvalidTarget, Reason::AppUnknown);

#[test]
fn nothing_is_touched_when_the_application_or_the_desktop_is_not_certain() {
    type Change = fn(&mut Mac);
    let running: [(&str, Change, Failure); 12] = [
        ("not installed", |m| m.installed.clear(), UNKNOWN),
        (
            "two copies installed",
            |m| m.installed.push(bundle(EDITOR, "/Users/a/Editor.app")),
            AMBIGUOUS,
        ),
        ("two processes", |m| m.starts(APP + 1), AMBIGUOUS),
        (
            "no accessibility grant",
            |m| m.trusted = false,
            Failure::Refused(Refusal::bare(EngineCode::PermissionDenied)),
        ),
        ("front unreadable", |m| m.front = None, UNREADABLE),
        ("window list unreadable", |m| m.windows = None, UNREADABLE),
        (
            "accessibility answers the user's application for its windows",
            |m| m.lists(USER, "AXApplication", None),
            NAMES_NO_WINDOW,
        ),
        (
            "accessibility answers the target for its windows",
            |m| m.lists(APP, "AXApplication", None),
            NAMES_NO_WINDOW,
        ),
        (
            "the target hangs",
            |m| drop(m.listed.insert(APP, AppWindows::Hung)),
            NO_ANSWER,
        ),
        ("its menus hang", |m| m.menu = Slice::Hung, NO_ANSWER),
        (
            "it has no menus",
            |m| m.menu = Slice::Read(Vec::new()),
            NEEDS_USER,
        ),
        (
            "no item of its menus opens a window",
            |m| m.menu = Slice::Read(vec![item(NEW, 1, "openDocument:", Some('O'))]),
            NEEDS_USER,
        ),
    ];
    for (case, change, expected) in running {
        let mut mac = Mac::windowless();
        change(&mut mac);
        assert_eq!(mac.open(EDITOR), Err(expected), "{case}");
        assert!(mac.is_untouched(), "{case}");
    }
}

#[test]
fn a_session_whose_accessibility_answers_applications_for_windows_launches_nothing() {
    let mut mac = Mac::idle();
    mac.lists(USER, "AXApplication", None);
    assert_eq!(mac.open(EDITOR), Err(NAMES_NO_WINDOW));
    assert!(mac.is_untouched());
}

#[test]
fn the_first_application_in_sight_that_lists_a_window_says_whether_windows_can_be_named() {
    let application = || AxWindow {
        role: "AXApplication".to_owned(),
        number: None,
    };
    let mut mac = Mac::idle();
    assert!(!answers_applications(&mut mac), "a healthy session");
    // In front of the user's window: one that hangs, and one without any window for accessibility.
    mac.draws(OTHER, 2);
    mac.listed.insert(OTHER, AppWindows::Hung);
    mac.draws(APP, 3);
    mac.listed.insert(APP, AppWindows::Listed(Vec::new()));
    mac.listed
        .insert(USER, AppWindows::Listed(vec![application()]));
    assert!(answers_applications(&mut mac));
    mac.drawn(1).on_screen = false;
    assert!(!answers_applications(&mut mac), "nobody in sight says so");
    mac.windows = None;
    assert!(
        !answers_applications(&mut mac),
        "an unread list is no proof"
    );
}

/// Four applications hang in front of the one that would say it.
#[test]
fn all_applications_together_have_one_second_to_answer() {
    let session = |hangs_ms| {
        let mut mac = Mac::idle();
        mac.listed.clear();
        mac.lists(USER, "AXApplication", None);
        for pid in OTHER..OTHER + 4 {
            mac.draws(pid, pid);
            mac.listed.insert(pid, AppWindows::Hung);
            mac.answer_ms.insert(pid, hangs_ms);
        }
        let start = mac.now;
        let answer = answers_applications(&mut mac);
        (answer, mac.now - start)
    };
    assert_eq!(session(200), (true, 800), "there is time left to ask");
    assert_eq!(session(500), (false, 1_000), "no longer than that");
}

#[test]
fn a_path_names_one_of_two_copies() {
    let mut mac = Mac::idle();
    let copy = bundle(EDITOR, "/Users/a/Editor.app");
    mac.installed.push(copy.clone());
    assert_eq!(mac.open("/Users/b/Editor.app"), Err(UNKNOWN));
    assert!(mac.is_untouched());
    assert_eq!(mac.open(&copy.path), Err(Failure::NoWindow));
    assert_eq!(mac.launched, [copy.path]);
}

#[test]
fn an_application_the_session_blocks_is_not_started() {
    // The shipped blocked-app table, asked through the session's own consent.
    let consent = Consent::new(ConsentView::default(), "local", Os::Macos);
    let mut mac = Mac::idle();
    let vault = "com.apple.keychainaccess";
    mac.installed.push(bundle(vault, "/Applications/Vault.app"));
    for (target, expected) in [
        (
            vault,
            refused(EngineCode::ControlRequired, Reason::DeniedApp),
        ),
        (EDITOR, Failure::NoWindow),
    ] {
        let mut asked = Vec::new();
        let result = open(
            &mut mac,
            Request {
                target,
                admit: &mut |app| {
                    asked.push(app.id.clone());
                    let app = AppTarget {
                        app_key: app.id.clone(),
                        bound: BoundIdentity::new(Some(app.executable.clone()), None),
                    };
                    let admitted = consent.admit_exec(Some(&app));
                    admitted.map(drop).map_err(|d| d.refusal.refusal())
                },
                interrupted: &mut || false,
            },
        );
        assert_eq!(result, Err(expected));
        assert_eq!(asked, [target]);
    }
    assert_eq!(mac.launched, ["/Applications/Editor.app"]);
}

#[test]
fn a_call_stopped_before_the_application_is_asked_touches_nothing() {
    for mut mac in [Mac::idle(), Mac::windowless()] {
        let request = Request {
            target: EDITOR,
            admit: &mut |_| Ok(()),
            interrupted: &mut || true,
        };
        let cancelled = Failure::Refused(Refusal::bare(EngineCode::Cancelled));
        assert_eq!(open(&mut mac, request), Err(cancelled));
        assert!(mac.is_untouched());
    }
}

#[test]
fn an_open_window_is_named_and_nothing_is_sent() {
    // One in sight, one on a hidden Space, one that was never shown.
    let mut mac = Mac::windowless();
    mac.shows(APP, 31);
    mac.draws(APP, 32);
    mac.elsewhere.insert(32, true);
    mac.draws(APP, 33);
    mac.drawn(33).on_screen = false;
    let windows = vec![32, 31];
    assert_eq!(
        mac.open(EDITOR),
        Ok(Opened::AlreadyOpen { pid: APP, windows })
    );
    assert!(mac.is_untouched());
}

#[test]
fn a_failure_after_the_application_was_asked_never_reads_as_nothing_sent() {
    use crate::apps::Front;
    use omo_computer_core::error::NothingSent;
    let came = |front| Failure::CameForward {
        pid: APP,
        window: None,
        front,
    };
    for failure in [
        came(Front::GivenBack),
        came(Front::UserMovedOn),
        came(Front::Kept),
        Failure::NoWindow,
        Failure::Interrupted,
    ] {
        let refusal = failure.refusal();
        let row = refusal.row().expect("a row of the error table");
        assert_eq!(row.nothing_sent, NothingSent::No, "{failure:?}");
    }
}
