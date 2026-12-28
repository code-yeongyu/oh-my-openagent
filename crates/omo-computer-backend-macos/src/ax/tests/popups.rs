//! Choosing a popup button's option by title: the option itself is pressed, so the menu never
//! opens, and a title that does not name one enabled option sends nothing.

use omo_computer_core::ax::{AxHandle, AxReader, Limits};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{node, FakeAx, Takes};
use crate::ax::popups::STEP_MS;
use crate::ax::seam::Element;
use crate::ax::MacAx;

const ONE: Delivered = Delivered { count: 1, of: 1 };
const POPUP: Element = 101;
const MENU: Element = 102;
const FIRST: Element = 200;

/// Window 7 with a popup button whose menu holds `titles` from element [`FIRST`] on.
fn popup(titles: &[&str], takes: Takes) -> FakeAx {
    let mut fake = FakeAx::default();
    fake.window(7, 70, 1_000, 100);
    fake.add(100, node("AXWindow"), vec![POPUP]);
    let options: Vec<Element> = (FIRST..).take(titles.len()).collect();
    for (element, title) in options.iter().zip(titles) {
        fake.option(*element, title);
    }
    fake.add(MENU, node("AXMenu"), options);
    fake.popup(POPUP, vec![MENU], takes);
    fake
}

fn open(fake: FakeAx) -> (MacAx<FakeAx>, AxHandle) {
    let mut ax = MacAx::new(fake);
    let root = ax.root("7").expect("root");
    let limits = Limits::of(&ax);
    let walked = omo_computer_core::ax::walk(&mut ax, root.node, &limits);
    let button = walked
        .nodes
        .iter()
        .find(|n| n.read.role == "AXPopUpButton")
        .and_then(|n| n.read.handle)
        .expect("popup handle");
    (ax, button)
}

struct Outcome {
    result: BackendResult<Delivered>,
    pressed: Vec<(Element, String)>,
    opened: u32,
    ms: u64,
    writes: usize,
}

/// Sets the popup to `title` after `change` altered the desktop behind the ref.
fn choose_after(fake: FakeAx, title: &str, change: impl FnOnce(&mut FakeAx)) -> Outcome {
    let (mut ax, button) = open(fake);
    change(ax.server_mut());
    let start = ax.server().now;
    let result = ax.set_value(button, title);
    let server = ax.server();
    Outcome {
        result,
        pressed: server.performed.clone(),
        opened: server.popup.as_ref().expect("popup").opened,
        ms: server.now - start,
        writes: server.writes.len(),
    }
}

fn choose(fake: FakeAx, title: &str) -> Outcome {
    choose_after(fake, title, |_| {})
}

fn press(element: Element) -> Vec<(Element, String)> {
    vec![(element, "AXPress".to_owned())]
}

#[test]
fn an_option_is_chosen_by_title_and_the_menu_never_opens() {
    let chosen = choose(popup(&["Red", "Green", "Blue"], Takes::Now), "Green");
    assert_eq!(chosen.result, Ok(ONE));
    assert_eq!(chosen.opened, 0, "the menu was opened");
    assert_eq!(chosen.pressed, press(FIRST + 1), "only the option");
    assert_eq!(chosen.writes, 0, "neither the value nor focus is written");
}

#[test]
fn a_title_that_names_no_single_enabled_option_sends_nothing() {
    let missing = Refusal::bare(EngineCode::InvalidTarget);
    let ambiguous = Refusal::bare(EngineCode::AmbiguousTarget);
    let cases: [(&[&str], &str, Refusal); 6] = [
        (&["Red", "Red"], "Red", ambiguous.clone()),
        (&["Red", "Blue", "Red"], "Red", ambiguous),
        (&["Red", "Blue"], "Green", missing.clone()),
        (&["Red", "Blue"], "red", missing.clone()),
        (&["Red", "Blue"], "Re", missing.clone()),
        (&["Red", "Blue "], "Blue", missing),
    ];
    for (titles, title, refusal) in cases {
        let chosen = choose(popup(titles, Takes::Now), title);
        assert_eq!(chosen.result, Err(refusal), "{title:?} in {titles:?}");
        assert_eq!((chosen.pressed, chosen.opened), (Vec::new(), 0));
    }
}

#[test]
fn a_disabled_popup_or_option_is_not_pressed() {
    for disabled in [POPUP, FIRST] {
        let mut fake = popup(&["Red"], Takes::Now);
        fake.nodes.get_mut(&disabled).expect("node").0.enabled = Some(false);
        let chosen = choose(fake, "Red");
        assert_eq!(
            chosen.result,
            Err(Refusal::bare(EngineCode::InvalidTarget)),
            "{disabled}"
        );
        assert_eq!((chosen.pressed, chosen.opened), (Vec::new(), 0));
    }
}

#[test]
fn a_popup_that_withholds_its_options_is_refused_and_stays_closed() {
    let mut fake = popup(&["Red"], Takes::Now);
    fake.nodes.get_mut(&POPUP).expect("popup").1.clear();
    fake.popup.as_mut().expect("popup").withheld = vec![MENU];
    let chosen = choose(fake, "Red");
    assert_eq!(
        chosen.result,
        Err(Refusal::new(
            EngineCode::AxUnsupported,
            Reason::PerformUnsupported
        ))
    );
    assert_eq!((chosen.pressed, chosen.opened), (Vec::new(), 0));
}

#[test]
fn a_second_match_past_the_first_batch_or_in_a_group_is_still_ambiguous() {
    let titles: Vec<String> = (0..130).map(|n| format!("Row {n}")).collect();
    let mut titles: Vec<&str> = titles.iter().map(String::as_str).collect();
    assert_eq!(
        choose(popup(&titles, Takes::Now), "Row 129").pressed,
        press(FIRST + 129)
    );
    titles[129] = "Row 0";
    let ambiguous = Err(Refusal::bare(EngineCode::AmbiguousTarget));
    assert_eq!(
        choose(popup(&titles, Takes::Now), "Row 0").result,
        ambiguous
    );

    let mut grouped = popup(&["Red", "Red"], Takes::Now);
    grouped.add(MENU, node("AXMenu"), vec![FIRST, 300]);
    grouped.add(300, node("AXGroup"), vec![FIRST + 1]);
    assert_eq!(choose(grouped, "Red").result, ambiguous);
}

#[test]
fn an_option_list_that_cannot_be_read_whole_sends_nothing() {
    let failed = Err(Refusal::bare(EngineCode::AxFailed));
    let hung = choose_after(popup(&["Red", "Blue"], Takes::Now), "Red", |fake| {
        fake.hung.push(FIRST + 1);
    });
    assert_eq!((hung.result, hung.pressed), (failed.clone(), Vec::new()));
    let gone = choose_after(popup(&["Red", "Blue"], Takes::Now), "Red", |fake| {
        fake.gone.push(FIRST + 1);
    });
    assert_eq!((gone.result, gone.pressed), (failed.clone(), Vec::new()));

    let silent = choose_after(popup(&["Red"], Takes::Now), "Red", |fake| {
        fake.hung.push(POPUP);
    });
    assert_eq!(
        (silent.result, silent.pressed),
        (failed.clone(), Vec::new())
    );
    assert_eq!(silent.writes, 0, "an unread control is not written to");

    let slow = choose_after(popup(&["Red"; 60], Takes::Now), "Red", |fake| {
        fake.read_cost_ms = 20;
    });
    assert_eq!((slow.result, slow.pressed), (failed, Vec::new()));
    assert!(slow.ms <= STEP_MS + 40, "gave up after {} ms", slow.ms);
}

#[test]
fn an_option_without_a_press_is_picked() {
    let mut fake = popup(&["Red"], Takes::Now);
    fake.unsupported = vec![(FIRST, "AXPress".into()), (FIRST, "AXConfirm".into())];
    let chosen = choose(fake, "Red");
    assert_eq!(chosen.result, Ok(ONE));
    assert_eq!(chosen.pressed, vec![(FIRST, "AXPick".to_owned())]);

    let gone = choose_after(popup(&["Red"], Takes::Now), "Red", |fake| {
        fake.gone.push(POPUP);
    });
    assert_eq!(gone.result, Err(Refusal::bare(EngineCode::StaleRef)));
}

#[test]
fn the_popup_reporting_the_title_is_the_verdict() {
    let unconfirmed = Err(Refusal::bare(EngineCode::AxUnconfirmed));
    let cases = [
        (Takes::Now, Ok(ONE), 0),
        (Takes::After(120), Ok(ONE), 120),
        (Takes::Silently(120), Ok(ONE), STEP_MS),
        (Takes::After(STEP_MS + 1), unconfirmed.clone(), STEP_MS),
        (Takes::Never, unconfirmed, STEP_MS),
    ];
    for (takes, expected, ms) in cases {
        let chosen = choose(popup(&["Red"], takes), "Red");
        assert_eq!((chosen.result, chosen.ms), (expected, ms), "{takes:?}");
        assert_eq!(chosen.pressed, press(FIRST), "{takes:?}: pressed once");
    }
}

#[test]
fn a_press_the_app_did_not_answer_is_judged_by_the_popup() {
    // `kAXErrorCannotComplete` reads as failed although the app may have taken the press.
    for (takes, expected) in [
        (Takes::After(50), Ok(ONE)),
        (Takes::Never, Err(Refusal::bare(EngineCode::AxUnconfirmed))),
    ] {
        let mut fake = popup(&["Red"], takes);
        fake.failing.push(FIRST);
        assert_eq!(choose(fake, "Red").result, expected, "{takes:?}");
    }
}

#[test]
fn an_unrelated_event_does_not_end_the_wait() {
    let chosen = choose_after(popup(&["Red"], Takes::After(120)), "Red", |fake| {
        for _ in 0..3 {
            fake.queue.push_back((0, storm()));
        }
    });
    assert_eq!((chosen.result, chosen.ms), (Ok(ONE), 120));
}

#[test]
fn events_that_keep_coming_do_not_extend_the_wait() {
    let chosen = choose_after(popup(&["Red"], Takes::Never), "Red", |fake| {
        fake.read_cost_ms = 10;
        for _ in 0..500 {
            fake.queue.push_back((0, storm()));
        }
    });
    assert_eq!(chosen.result, Err(Refusal::bare(EngineCode::AxUnconfirmed)));
    assert!(chosen.ms <= 2 * STEP_MS, "waited {} ms", chosen.ms);
}

fn storm() -> crate::ax::seam::Notified {
    crate::ax::seam::Notified {
        notification: "AXLayoutChanged".into(),
        pid: 70,
        element: 100,
        window: Some(7),
    }
}
