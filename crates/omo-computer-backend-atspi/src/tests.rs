use omo_computer_core::ax::{walk, AxHandle, AxReader, Limits, Slice, Walk, WindowKey};
use omo_computer_core::backend::{Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Rect;

use crate::bus::BusError;
use crate::fake::{extents, facts, id, window, Fake, PID};
use crate::reader::AtspiTree;

type Tree = AtspiTree<Fake, Fake>;

fn tree(fake: &Fake) -> Tree {
    AtspiTree::new(fake.clone(), fake.clone())
}

fn read(tree: &mut Tree, window: &str) -> Result<Walk, Refusal> {
    let root = tree.root(window)?;
    let limits = Limits::of(tree);
    Ok(walk(tree, root.node, &limits))
}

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

#[test]
fn a_window_reads_as_its_tree_with_text_and_without_passwords() {
    let mut tree = tree(&Fake::notes(1.0, 1));
    let root = tree.root("9").expect("root");
    assert_eq!(
        root.window,
        WindowKey {
            id: "9".into(),
            pid: PID,
            process_start: 777
        }
    );
    let walk = read(&mut tree, "9").expect("walk");
    assert!(walk.complete);
    let seen: Vec<_> = walk
        .nodes
        .iter()
        .map(|node| {
            (
                node.read.role.as_str(),
                node.read.title.as_deref(),
                node.read.value.as_deref(),
                node.read.secure,
            )
        })
        .collect();
    assert_eq!(
        seen,
        [
            ("window", Some("Notes"), None, false),
            ("button", Some("Save"), None, false),
            ("textfield", None, Some("hello"), false),
            ("textfield", None, None, true),
        ]
    );
}

#[test]
fn bounds_are_logical_whether_or_not_the_toolkit_scales_itself() {
    let expected = Rect {
        x: 310.0,
        y: 210.0,
        width: 80.0,
        height: 20.0,
    };
    let halved = Rect {
        x: 155.0,
        y: 105.0,
        width: 40.0,
        height: 10.0,
    };
    // Scale 1; a toolkit that scales itself at 2; one that reports device pixels at 2.
    for (scale, unit, bounds) in [(1.0, 1, expected), (2.0, 2, expected), (2.0, 1, halved)] {
        let walk = read(&mut tree(&Fake::notes(scale, unit)), "9").expect("walk");
        assert_eq!(
            walk.nodes[1].read.bounds,
            Some(bounds),
            "scale {scale}, unit {unit}"
        );
    }
}

#[test]
fn a_frame_that_reports_no_place_gives_no_bounds() {
    let fake = Fake::notes(1.0, 1);
    if let Some((frame, _)) = fake.scene().objects.get_mut(&id("/frame")) {
        frame.extents = Some(extents(0, 0, 400, 324));
    }
    let walk = read(&mut tree(&fake), "9").expect("walk");
    assert_eq!(walk.nodes[1].read.bounds, None);
}

#[test]
fn two_windows_with_one_title_are_told_apart_by_place_or_refused() {
    let fake = Fake::notes(1.0, 1);
    fake.scene()
        .windows
        .push(window("10", "Notes", extents(900, 200, 400, 300), 1.0));
    let mut twin = facts("frame", "Notes");
    twin.extents = Some(extents(900, 176, 400, 324));
    fake.put("/twin", twin, &[]);
    fake.put("/app", facts("application", "editor"), &["/twin", "/frame"]);
    let mut tree = tree(&fake);
    assert_eq!(read(&mut tree, "9").expect("left").nodes.len(), 4);
    assert_eq!(read(&mut tree, "10").expect("right").nodes.len(), 1);
    // Both windows at one place: nothing tells the frames apart.
    let place = fake.scene().windows[0].bounds;
    fake.scene().windows[1].bounds = place;
    assert_eq!(
        read(&mut tree, "9").err(),
        Some(Refusal::new(EngineCode::InvalidTarget, Reason::Ambiguous))
    );
    fake.put("/app", facts("application", "editor"), &["/frame"]);
    assert_eq!(
        read(&mut tree, "9").err(),
        Some(Refusal::new(EngineCode::InvalidTarget, Reason::Ambiguous))
    );
}

#[test]
fn a_window_without_a_tree_is_refused_by_what_is_missing() {
    let unsupported = |reason| Some(Refusal::new(EngineCode::AxUnsupported, reason));
    let fake = Fake::notes(1.0, 1);
    assert_eq!(
        read(&mut tree(&fake), "11").err(),
        Some(Refusal::bare(EngineCode::WindowNotFound))
    );
    fake.scene().windows[0].title = "Other".into();
    assert_eq!(
        read(&mut tree(&fake), "9").err(),
        unsupported(Reason::SnapshotUnsupported)
    );
    fake.scene().applications.clear();
    assert_eq!(
        read(&mut tree(&fake), "9").err(),
        unsupported(Reason::NotOnBus)
    );
    fake.scene().no_bus = true;
    assert_eq!(
        read(&mut tree(&fake), "9").err(),
        unsupported(Reason::NotOnBus)
    );
}

#[test]
fn a_control_that_does_not_answer_cuts_the_tree_and_does_not_end_it() {
    let fake = Fake::notes(1.0, 1);
    fake.scene().hung.push(id("/body"));
    let walk = read(&mut tree(&fake), "9").expect("walk");
    assert!(!walk.complete);
    assert_eq!(walk.nodes[1].read.title.as_deref(), Some("Save"));
}

#[test]
fn a_long_list_is_asked_for_once_and_read_in_slices() {
    let fake = Fake::notes(1.0, 1);
    let mut tree = tree(&fake);
    let root = tree.root("9").expect("root").node.handle.expect("handle");
    fake.scene().children_calls = 0;
    fake.scene().read_ms = 10;
    let Slice::Read(first) = tree.children(root, 0, 5) else {
        panic!("hung")
    };
    let Slice::Read(rest) = tree.children(root, 1, 1_000) else {
        panic!("hung")
    };
    assert_eq!((first.len(), rest.len()), (1, 2));
    assert_eq!(fake.scene().children_calls, 1);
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
fn a_window_without_a_place_gives_its_elements_none() {
    let fake = Fake::notes(1.0, 1);
    fake.scene().windows = vec![window("9", "Notes", extents(0, 0, 0, 0), 1.0)];
    let walk = read(&mut tree(&fake), "9").expect("walk");
    assert!(walk.nodes.iter().all(|node| node.read.bounds.is_none()));
}
