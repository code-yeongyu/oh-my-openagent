//! What is done to a control, and what is refused with nothing done.

use omo_computer_core::ax::AxHandle;
use omo_computer_core::backend::{Delivered, Semantic};

use super::*;

fn handle(tree: &mut Tree, name: &str) -> AxHandle {
    let walk = read(tree, "9").expect("tree");
    let found = walk
        .nodes
        .iter()
        .find(|node| node.read.title.as_deref() == Some(name));
    found.and_then(|node| node.read.handle).expect("element")
}

fn press() -> Semantic {
    Semantic("press".into())
}

/// The text field of the window, and its password field.
fn fields(tree: &mut Tree) -> [AxHandle; 2] {
    let walk = read(tree, "9").expect("tree");
    [2, 3].map(|at| walk.nodes[at].read.handle.expect("a handle"))
}

#[test]
fn press_runs_the_controls_own_click_once() {
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let save = handle(&mut tree, "Save");
    assert_eq!(
        tree.perform(save, &press()),
        Ok(Delivered { count: 1, of: 1 })
    );
    assert_eq!(fake.scene().acted, [(id("/save"), 2)]);
}

#[test]
fn press_is_refused_with_nothing_done() {
    let unsupported = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
    let changed = Refusal::new(EngineCode::StaleRef, Reason::IdentityChanged);
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let save = handle(&mut tree, "Save");
    let frame = handle(&mut tree, "Notes");
    assert_eq!(
        tree.perform(save, &Semantic("focus".into())),
        Err(unsupported.clone())
    );
    assert_eq!(
        tree.perform(frame, &press()),
        Err(unsupported.clone()),
        "no action to run"
    );
    assert_eq!(
        tree.perform(AxHandle(999), &press()),
        Err(Refusal::bare(EngineCode::StaleRef))
    );
    if let Some((facts, _)) = fake.scene().objects.get_mut(&id("/save")) {
        facts.states.enabled = false;
    }
    assert_eq!(tree.perform(save, &press()), Err(unsupported), "disabled");
    fake.scene().windows[0].process_start += 1;
    assert_eq!(
        tree.perform(save, &press()),
        Err(changed),
        "another process has the window id"
    );
    fake.scene().windows[0].process_start -= 1;
    fake.scene().objects.remove(&id("/save"));
    assert_eq!(
        tree.perform(save, &press()),
        Err(Refusal::bare(EngineCode::StaleRef))
    );
    assert!(fake.scene().acted.is_empty());
}

#[test]
fn an_unanswered_press_is_unconfirmed_and_never_repeated() {
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let save = handle(&mut tree, "Save");
    fake.scene().act = Some(Err(BusError::Timeout));
    assert_eq!(
        tree.perform(save, &press()),
        Err(Refusal::bare(EngineCode::AxUnconfirmed))
    );
    fake.scene().act = Some(Ok(false));
    assert_eq!(
        tree.perform(save, &press()),
        Err(Refusal::bare(EngineCode::AxFailed))
    );
    assert_eq!(fake.scene().acted.len(), 2);
}

#[test]
fn a_new_text_goes_to_its_own_field_and_is_read_back() {
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let [body, _] = fields(&mut tree);
    // Longer than one read returns, and not all of it one byte a character.
    for text in ["", "caf\u{e9}", &"\u{e9}".repeat(5_000)] {
        let sent = tree.set_value(body, text);
        assert_eq!(sent, Ok(Delivered { count: 1, of: 1 }));
        assert_eq!(fake.scene().texts[&id("/body")], text);
    }
    assert_eq!(fake.scene().texts[&id("/secret")], "hunter2");
    assert!(fake.scene().acted.is_empty());
}

#[test]
fn a_new_text_is_refused_with_nothing_written() {
    let unsupported = Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported);
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let save = handle(&mut tree, "Save");
    let [body, secret] = fields(&mut tree);
    for (name, field) in [("a button", save), ("a password field", secret)] {
        assert_eq!(
            tree.set_value(field, "x"),
            Err(unsupported.clone()),
            "{name}"
        );
    }
    if let Some((facts, _)) = fake.scene().objects.get_mut(&id("/body")) {
        facts.states.enabled = false;
    }
    assert_eq!(tree.set_value(body, "x"), Err(unsupported), "disabled");
    fake.scene().windows[0].process_start += 1;
    let changed = Refusal::new(EngineCode::StaleRef, Reason::IdentityChanged);
    assert_eq!(tree.set_value(body, "x"), Err(changed));
    assert!(fake.scene().written.is_empty());
}

#[test]
fn a_text_that_may_not_have_arrived_is_unconfirmed_and_never_repeated() {
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let [body, _] = fields(&mut tree);
    let answers = [
        (Ok(true), EngineCode::AxUnconfirmed),
        (Err(BusError::Timeout), EngineCode::AxUnconfirmed),
        (Ok(false), EngineCode::AxFailed),
    ];
    for (count, (answer, told)) in (1..).zip(answers) {
        fake.scene().write = Some(answer);
        assert_eq!(tree.set_value(body, "x"), Err(Refusal::bare(told)));
        assert_eq!(fake.scene().written.len(), count);
    }
}
