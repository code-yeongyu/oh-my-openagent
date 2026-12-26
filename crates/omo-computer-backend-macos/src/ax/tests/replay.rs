//! Replays of the macOS web-field properties through the AX fake.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::web_fields::{form, give_role, one_write, shown, NAME, QUANTITY, UNCONFIRMED};

#[test]
fn background_write_stays_behind() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    assert_eq!(ax.set_value(quantity, "3"), Ok(super::web_fields::ONE));
    assert_eq!(ax.server().writes, one_write(), "no focus write");
    assert!(
        ax.server().performed.is_empty(),
        "no action brings it forward"
    );
}

#[test]
fn unfocused_web_field_is_refused() {
    let (mut ax, quantity) = form("3", Some(NAME));
    give_role(&mut ax, "AXIncrementor");
    let refused = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
    assert_eq!(ax.set_value(quantity, "3"), Err(refused));
    assert_eq!(ax.server().writes, [], "nothing written");
    assert!(ax.server().performed.is_empty(), "nothing performed");
}

#[test]
fn wrong_field_is_never_reported_as_success() {
    let (mut ax, quantity) = form("3", Some(QUANTITY));
    ax.server_mut().focus_moves_to = Some(NAME);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(
        shown(&ax, QUANTITY),
        Some("3"),
        "the target was not written"
    );
    assert_eq!(
        shown(&ax, NAME),
        Some("3"),
        "the write went to the focused field"
    );
    assert_eq!(ax.server().writes, one_write());
}

#[test]
fn never_retries() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    ax.server_mut().focus_moves_to = Some(NAME);
    ax.server_mut().failing.push(QUANTITY);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(
        ax.server().writes,
        one_write(),
        "one write, never sent again"
    );
}
