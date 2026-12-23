//! AX actions, the value-verb ladder, menus without focus moves, and the source guards.

use omo_computer_core::ax::{walk, AxHandle, AxReader, Limits, Slice, SLICE_MS};
use omo_computer_core::backend::{Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use super::kit::{node, FakeAx};
use crate::ax::seam::{Attributes, AxValue};
use crate::ax::MacAx;

const ONE: Delivered = Delivered { count: 1, of: 1 };

fn field() -> (MacAx<FakeAx>, AxHandle) {
    let mut fake = FakeAx::default();
    fake.window(7, 70, 1_000, 100);
    fake.tree(100, 2, 1);
    let mut ax = MacAx::new(fake);
    let root = ax.root("7").expect("root");
    let limits = Limits::of(&ax);
    let handle = walk(&mut ax, root.node, &limits).nodes[1]
        .read
        .handle
        .expect("handle");
    (ax, handle)
}

#[test]
fn press_falls_back_through_the_ax_ladder() {
    let (mut ax, handle) = field();
    ax.server_mut().unsupported.push((101, "AXPress".into()));
    assert_eq!(ax.perform(handle, &Semantic("press".into())), Ok(ONE));
    assert_eq!(ax.server().performed, vec![(101, "AXConfirm".to_owned())]);
    assert_eq!(
        ax.perform(handle, &Semantic("teleport".into())),
        Err(Refusal::new(
            EngineCode::AxUnsupported,
            Reason::PerformUnsupported
        ))
    );
}

#[test]
fn set_value_and_select_text_write_the_attribute() {
    let (mut ax, handle) = field();
    let reads = ax.server().reads[&101];
    assert_eq!(ax.set_value(handle, "hello"), Ok(ONE));
    assert_eq!(
        ax.server().reads[&101],
        reads + 1,
        "its role; the session reads the value"
    );
    assert_eq!(ax.select_text(handle, 1, 3), Ok(ONE));
    let writes: Vec<_> = ax
        .server()
        .writes
        .iter()
        .map(|(e, a, v)| (*e, a.clone(), v.clone()))
        .collect();
    assert_eq!(
        writes,
        vec![
            (101, "AXValue".to_owned(), AxValue::Text("hello".into())),
            (
                101,
                "AXSelectedTextRange".to_owned(),
                AxValue::Range {
                    location: 1,
                    length: 3
                }
            ),
        ]
    );
}

/// The skill sends the model to an element's `actions` for the names.
#[test]
fn an_action_answers_to_the_name_the_element_gives_it() {
    let (mut ax, handle) = field();
    let press = "AXPress".to_owned();
    let names = vec![press.clone()];
    ax.server_mut().action_names.insert(101, names);
    let Slice::Read(Some(read)) = ax.node(handle, SLICE_MS) else {
        panic!("the element answers");
    };
    assert_eq!(read.actions, [press.clone()]);
    assert_eq!(ax.perform(handle, &Semantic(press.clone())), Ok(ONE));
    assert_eq!(ax.server().performed, vec![(101, press)]);
    let raise = ax.perform(handle, &Semantic("AXRaise".into()));
    assert!(raise.is_err(), "it would change the order of the windows");
}

/// Safari puts a value into the field that has the focus and answers that all went well.
#[test]
fn a_value_for_a_web_field_never_lands_in_the_one_that_has_the_focus() {
    let (mut ax, handle) = field();
    let server = ax.server_mut();
    server.nodes.get_mut(&101).expect("quantity").0 = Attributes {
        focused: Some(false),
        ..node("AXTextField")
    };
    let name = Attributes {
        value: Some("Mina".into()),
        focused: Some(true),
        ..node("AXTextField")
    };
    server.add(300, name, Vec::new());
    server.page_focus = Some(300);
    let shown = |ax: &MacAx<FakeAx>, id| ax.server().nodes[&id].0.value.clone();

    ax.server_mut().is_focus_stuck = true;
    let failed = Err(Refusal::bare(EngineCode::AxFailed));
    assert_eq!(ax.set_value(handle, "3"), failed);
    let is_written = ax.server().writes.iter().any(|w| w.1 == "AXValue");
    assert!(!is_written, "without the focus nothing is written");

    ax.server_mut().is_focus_stuck = false;
    assert_eq!(ax.set_value(handle, "3"), Ok(ONE));
    assert_eq!(shown(&ax, 300).as_deref(), Some("Mina"));
    assert_eq!(shown(&ax, 101).as_deref(), Some("3"));
}

/// The app may have acted, so neither the same rung nor the next one is tried.
#[test]
fn an_act_the_app_did_not_answer_is_unconfirmed_and_sent_once() {
    let unconfirmed = Err(Refusal::bare(EngineCode::AxUnconfirmed));
    let (mut ax, handle) = field();
    ax.server_mut().unanswered.push(101);
    assert_eq!(ax.perform(handle, &Semantic("press".into())), unconfirmed);
    assert_eq!(ax.server().performed, vec![(101, "AXPress".to_owned())]);
    assert_eq!(ax.set_value(handle, "hello"), unconfirmed);
    assert_eq!(ax.server().writes.len(), 1);
}

#[test]
fn menus_list_and_select_without_moving_focus() {
    let mut fake = FakeAx::default();
    fake.window(7, 70, 1_000, 100);
    fake.menu_bars.insert(70, 500);
    fake.add(500, node("AXMenuBar"), vec![501]);
    fake.add(
        501,
        Attributes {
            title: Some("File".into()),
            ..node("AXMenuBarItem")
        },
        vec![502],
    );
    fake.add(502, node("AXMenu"), vec![503, 504]);
    fake.add(
        503,
        Attributes {
            title: Some("Open".into()),
            enabled: Some(true),
            ..node("AXMenuItem")
        },
        Vec::new(),
    );
    fake.add(
        504,
        Attributes {
            title: Some("Close".into()),
            enabled: Some(false),
            ..node("AXMenuItem")
        },
        Vec::new(),
    );
    let mut ax = MacAx::new(fake);
    let items: Vec<_> = ax
        .menu(70)
        .expect("menu")
        .into_iter()
        .map(|i| (i.path.join(">"), i.enabled))
        .collect();
    assert_eq!(
        items,
        vec![
            ("File>Open".to_owned(), true),
            ("File>Close".to_owned(), false)
        ]
    );
    assert_eq!(ax.select_menu(70, &["File", "Open"]), Ok(ONE));
    assert_eq!(
        ax.server().performed,
        vec![(503, "AXPress".to_owned())],
        "only the leaf is pressed"
    );
    assert!(ax.server().writes.is_empty(), "focus is never written");
    assert!(ax.select_menu(70, &["File", "Missing"]).is_err());
}

fn ax_sources() -> Vec<(String, String)> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/ax");
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("src/ax") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "rs")
                && !path.ends_with("tests/actions.rs")
            {
                out.push((
                    path.display().to_string(),
                    std::fs::read_to_string(&path).expect("read"),
                ));
            }
        }
    }
    out
}

#[test]
fn source_guard_no_enhanced_user_interface_and_no_sleep() {
    let enhanced = ["AXEnhanced", "UserInterface"].concat();
    let sleep = ["thread::", "sleep"].concat();
    for (path, text) in ax_sources() {
        assert!(
            !text.contains(&enhanced),
            "{path} names the attribute that reflows the app"
        );
        assert!(!text.contains(&sleep), "{path} sleeps");
    }
}
