//! Input while the watch for a user at work is missing or was lost.

use super::parts::{desktop, post};
use super::*;
use omo_computer_core::params::Point;

fn click(backend: &mut X11Backend<FakeX>) -> BackendResult<Delivered> {
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    let aim = Point { x: 341.0, y: 217.0 };
    post(backend, InputEvent::PointerMove(aim))?;
    post(backend, button(true))?;
    post(backend, button(false))
}

#[test]
fn no_click_is_sent_or_offered_while_nobody_hears_the_user() {
    type Lose = fn(&mut X11Backend<FakeX>, &FakeRaw);
    let losses: [(&str, Lose); 3] = [
        ("lost", |_, raw| raw.script().lost = true),
        ("never opened", |backend, _| {
            let none = || Err(XError("no XInput extension".into()));
            backend.parts.watch = Some(RefCell::new(UserWatch::new(Box::new(none))));
        }),
        ("absent", |backend, _| backend.parts.watch = None),
    ];
    let deaf = Refusal::new(EngineCode::BackgroundUnavailable, Reason::Deaf);
    for (loss, lose) in losses {
        let (mut backend, input, raw) = desktop("");
        backend.windows(&WindowFilter::default()).expect("windows");
        click(&mut backend).expect("heard");
        lose(&mut backend, &raw);
        assert_eq!(click(&mut backend), Err(deaf.clone()), "{loss}");
        assert_eq!(input.scene().clicks.len(), 1, "{loss}");
        let capabilities = backend.capabilities();
        assert!(!capabilities.background_window_input, "{loss}");
        assert!(capabilities.delivery_modes.is_empty(), "{loss}");
        assert_eq!(capabilities.window_input.reason.as_deref(), Some("deaf"));
    }
}

/// The session looked at the user before the gap, so the click that meets it stays unsent too.
#[test]
fn a_gap_in_the_middle_of_a_click_ends_it_and_the_next_one_goes_out() {
    let (mut backend, input, raw) = desktop("");
    backend.windows(&WindowFilter::default()).expect("windows");
    let aim = Point { x: 341.0, y: 217.0 };
    post(&mut backend, InputEvent::PointerMove(aim)).expect("aimed");
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    post(&mut backend, button(true)).expect("held back");
    raw.script().lost = true;
    post(&mut backend, button(false)).expect_err("unheard");
    raw.script().lost = false;
    assert!(input.scene().clicks.is_empty());
    assert!(backend.capabilities().background_window_input);
    click(&mut backend).expect("heard again");
    assert_eq!(input.scene().clicks.len(), 1);
}
