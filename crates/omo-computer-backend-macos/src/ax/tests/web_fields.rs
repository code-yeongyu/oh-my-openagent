//! `setValue` on the controls of a web page. Safari puts a value into the field that has the
//! focus, whichever field it was sent to, and answers that all went well.

use omo_computer_core::ax::{walk, AxHandle, AxReader, Limits};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal};
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{node, FakeAx};
use crate::ax::seam::{Attributes, AxValue, Element};
use crate::ax::MacAx;

pub(super) const ONE: Delivered = Delivered { count: 1, of: 1 };
pub(super) const UNCONFIRMED: BackendResult<Delivered> =
    Err(Refusal::bare(EngineCode::AxUnconfirmed));
pub(super) const QUANTITY: Element = 101;
pub(super) const NAME: Element = 102;

/// A form whose Name holds "Mina" and whose Quantity holds `quantity`; the ref is Quantity's.
pub(super) fn form(quantity: &str, page_focus: Option<Element>) -> (MacAx<FakeAx>, AxHandle) {
    let mut fake = FakeAx::default();
    fake.window(7, 70, 1_000, 100);
    fake.add(100, node("AXWindow"), vec![QUANTITY, NAME]);
    for (field, title, value) in [(QUANTITY, "Quantity", quantity), (NAME, "Name", "Mina")] {
        let attributes = Attributes {
            title: Some(title.into()),
            value: Some(value.into()),
            focused: Some(false),
            ..node("AXTextField")
        };
        fake.add(field, attributes, Vec::new());
    }
    fake.page_focus = page_focus;
    let mut ax = MacAx::new(fake);
    let root = ax.root("7").expect("root");
    let limits = Limits::of(&ax);
    let handle = walk(&mut ax, root.node, &limits)
        .nodes
        .iter()
        .find(|n| n.read.title.as_deref() == Some("Quantity"))
        .and_then(|n| n.read.handle)
        .expect("quantity");
    (ax, handle)
}

pub(super) fn shown(ax: &MacAx<FakeAx>, field: Element) -> Option<&str> {
    ax.server().nodes[&field].0.value.as_deref()
}

/// The one write `setValue` may make: a focus write would bring the browser to the front.
pub(super) fn one_write() -> Vec<(Element, String, AxValue)> {
    vec![(QUANTITY, "AXValue".into(), AxValue::Text("3".into()))]
}

#[test]
fn a_web_field_without_the_focus_is_refused_with_nothing_written() {
    let (mut ax, quantity) = form("", Some(NAME));
    let refused = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
    assert_eq!(ax.set_value(quantity, "3"), Err(refused));
    assert_eq!(ax.server().writes, [], "neither a value nor a focus");
    assert_eq!(shown(&ax, NAME), Some("Mina"));
}

#[test]
fn a_web_field_with_the_focus_takes_the_value() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    assert_eq!(ax.set_value(quantity, "3"), Ok(ONE));
    assert_eq!(ax.server().writes, one_write());
    assert_eq!(shown(&ax, QUANTITY), Some("3"));
}

#[test]
fn a_value_that_lands_beside_an_empty_field_is_unconfirmed_and_not_sent_again() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    ax.server_mut().focus_moves_to = Some(NAME);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(ax.server().writes, one_write());
}

/// The field shows the text because it did before the write, which went into the other one.
#[test]
fn a_value_that_lands_beside_a_field_already_holding_it_is_unconfirmed_and_not_sent_again() {
    let (mut ax, quantity) = form("3", Some(QUANTITY));
    ax.server_mut().focus_moves_to = Some(NAME);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(shown(&ax, NAME), Some("3"), "the write went astray");
    assert_eq!(ax.server().writes, one_write());
}

/// The app may have taken the write, so the answer never says that nothing was sent.
#[test]
fn a_web_write_that_fails_and_does_not_show_is_unconfirmed() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    ax.server_mut().focus_moves_to = Some(NAME);
    ax.server_mut().failing.push(QUANTITY);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(ax.server().writes, one_write());
}

#[test]
fn a_value_the_page_reformats_is_unconfirmed() {
    let (mut ax, quantity) = form("", Some(QUANTITY));
    ax.server_mut().reformatted = Some("3.00".into());
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(ax.server().writes, one_write());
}

#[test]
fn a_native_text_field_takes_a_value_without_the_focus() {
    let (mut ax, quantity) = form("", None);
    assert_eq!(ax.set_value(quantity, "3"), Ok(ONE));
    assert_eq!(ax.server().writes, one_write());
}

pub(super) fn give_role(ax: &mut MacAx<FakeAx>, role: &str) {
    let quantity = ax.server_mut().nodes.get_mut(&QUANTITY).expect("quantity");
    quantity.0.role = role.into();
}

/// The control shows the value because it did before the write, which would go into the other one.
#[test]
fn a_page_control_of_any_role_without_the_focus_is_refused_with_nothing_written() {
    let (mut ax, quantity) = form("3", Some(NAME));
    give_role(&mut ax, "AXIncrementor");
    let refused = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
    assert_eq!(ax.set_value(quantity, "3"), Err(refused));
    assert_eq!(ax.server().writes, []);
    assert_eq!(shown(&ax, NAME), Some("Mina"));
}

#[test]
fn a_page_control_of_any_role_that_loses_the_focus_is_unconfirmed() {
    let (mut ax, quantity) = form("3", Some(QUANTITY));
    give_role(&mut ax, "AXIncrementor");
    ax.server_mut().focus_moves_to = Some(NAME);
    assert_eq!(ax.set_value(quantity, "3"), UNCONFIRMED);
    assert_eq!(ax.server().writes, one_write());
}

#[test]
fn a_native_control_takes_a_value_when_the_way_to_its_window_is_unread() {
    let (mut ax, quantity) = form("", None);
    give_role(&mut ax, "AXIncrementor");
    ax.server_mut().is_chain_unread = true;
    assert_eq!(ax.set_value(quantity, "3"), Ok(ONE));
    assert_eq!(ax.server().writes, one_write());
}

#[test]
fn an_unfocused_text_field_is_not_written_when_the_way_to_its_window_is_unread() {
    let (mut ax, quantity) = form("", None);
    ax.server_mut().is_chain_unread = true;
    let failed = Err(Refusal::bare(EngineCode::AxFailed));
    assert_eq!(ax.set_value(quantity, "3"), failed);
    assert_eq!(ax.server().writes, []);
}
