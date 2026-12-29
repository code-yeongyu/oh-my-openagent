//! The reader (one cached read per node, the cut on a hung child, password values) and the
//! loading predicate.

use omo_computer_core::ax::{AxReader, Slice, SLICE_MS};
use omo_computer_core::backend::SettleSource;
use omo_computer_core::error::EngineCode;
use omo_computer_core::observation::BusyIndicator;

use super::kit::{props, FakeUia};
use crate::uia::handlers::{automation_kind, property_kind, structure_kind};
use crate::uia::seam::Props;
use crate::uia::WinUia;

fn window_with(children: Vec<(u64, Props)>) -> FakeUia {
    let mut fake = FakeUia::default();
    fake.window(7, 70, 100);
    let ids = children.iter().map(|(id, _)| *id).collect();
    fake.add(100, props("Window"), ids);
    for (id, child) in children {
        fake.add(id, child, Vec::new());
    }
    fake
}

#[test]
fn root_and_children_read_once_per_node_and_hide_password_values() {
    let button = Props {
        name: Some("OK".into()),
        patterns: vec!["Invoke".into()],
        ..props("Button")
    };
    let password = Props {
        value: Some("hunter2".into()),
        password: true,
        ..props("Edit")
    };
    let mut uia = WinUia::new(window_with(vec![(101, button), (102, password)]));
    let root = uia.root("7").expect("root");
    assert_eq!((root.window.pid, root.app.as_str()), (70, "app70.exe"));
    assert_eq!(root.node.child_count, 2);
    let Some(handle) = root.node.handle else {
        panic!("the root carries a handle");
    };
    let Slice::Read(children) = uia.children(handle, 0, SLICE_MS) else {
        panic!("not hung");
    };
    assert_eq!(children[0].title.as_deref(), Some("OK"));
    assert_eq!(children[0].actions, vec!["Invoke".to_owned()]);
    assert_eq!(
        children[1].value, None,
        "a password value is never read out"
    );
    assert!(children[1].secure);
}

#[test]
fn a_hung_child_cuts_the_batch_and_an_unknown_window_is_not_found() {
    let mut fake = window_with(vec![(101, props("Button")), (102, props("Button"))]);
    fake.hung.push(102);
    let mut uia = WinUia::new(fake);
    let root = uia.root("7").expect("root");
    let Some(handle) = root.node.handle else {
        panic!("handle");
    };
    let Slice::Read(children) = uia.children(handle, 0, SLICE_MS) else {
        panic!("the first child answered");
    };
    assert_eq!(children.len(), 1);
    assert_eq!(
        uia.root("9").map(|_| ()).map_err(|r| r.code),
        Err(EngineCode::WindowNotFound)
    );
}

#[test]
fn busy_predicate_names_aria_busy_spinner_and_indeterminate_progress() {
    let cases = [
        (
            Props {
                aria_properties: Some("live=polite;busy=true".into()),
                ..props("Group")
            },
            Some(BusyIndicator::AxBusy),
        ),
        (
            Props {
                class_name: Some("ProgressRing".into()),
                ..props("ProgressBar")
            },
            Some(BusyIndicator::Spinner),
        ),
        (props("ProgressBar"), Some(BusyIndicator::Progress)),
        (
            Props {
                range_value: true,
                ..props("ProgressBar")
            },
            None,
        ),
    ];
    for (child, expected) in cases {
        let mut uia = WinUia::new(window_with(vec![(101, child.clone())]));
        assert_eq!(uia.busy("7"), Ok(expected), "{child:?}");
    }
}

#[test]
fn kinds_use_the_uia_names_the_session_classifies() {
    assert_eq!(automation_kind(20_016), "WindowOpened");
    assert_eq!(automation_kind(20_017), "WindowClosed");
    assert_eq!(automation_kind(20_009), "AutomationEvent:Invoke_Invoked");
    assert_eq!(automation_kind(1), "AutomationEvent:1");
    assert_eq!(property_kind(30_045), "PropertyChanged:ValueValue");
    assert_eq!(structure_kind(5), "StructureChanged:ChildrenReordered");
    assert_eq!(structure_kind(9), "StructureChanged:9");
}
