//! Amendment A1: which element keeps its number across observations, and that no number is
//! ever given to a second element.

use std::collections::{BTreeMap, BTreeSet};

use super::super::testkit::{el, Tree};
use super::super::{Expiry, RefRegistry, Resolved};
use super::{n_of, numbers, snap};

#[test]
fn ref_numbers_are_never_reused_in_a_session() {
    // Two windows; elements with an object, with a native id, and with neither.
    let a0 = el("window", "A").obj(1).kids(vec![
        el("button", "kept").obj(10),
        el("textfield", "by-id").id("email"),
        el("button", "anon-1"),
        el("button", "anon-2"),
    ]);
    let a1 = el("window", "A").obj(1).kids(vec![
        el("button", "anon-1"),
        el("button", "kept").obj(10),
        el("button", "new"),
    ]);
    let b0 = el("window", "B")
        .obj(2)
        .kids(vec![el("button", "kept").obj(10), el("button", "anon-1")]);
    let mut tree = Tree::default()
        .window("a", 1, vec![a0, a1])
        .window("b", 2, vec![b0]);
    let mut refs = RefRegistry::default();
    let mut owner: BTreeMap<u64, String> = BTreeMap::new();
    let mut highest = 0;
    let record =
        |refs: &RefRegistry, window: &str, number: u64, owner: &mut BTreeMap<u64, String>| {
            let mut fresh = Vec::new();
            for (title, n) in numbers(refs, window, number) {
                let element = match title.as_str() {
                    "kept" | "A" | "B" | "by-id" => format!("{window}/{title}"),
                    _ => format!("{window}/{title}@s{number}"),
                };
                let previous = owner.insert(n, element.clone());
                if let Some(previous) = previous {
                    assert_eq!(previous, element, "e{n} named two elements");
                } else {
                    fresh.push(n);
                }
            }
            fresh
        };
    for round in 0..12 {
        tree.show("a", round % 2);
        let number = snap(&mut tree, &mut refs, "a");
        let fresh = record(&refs, "a", number, &mut owner);
        assert!(
            fresh.iter().all(|n| *n > highest),
            "a fresh number is above every earlier one: {fresh:?} vs {highest}"
        );
        let number = snap(&mut tree, &mut refs, "b");
        record(&refs, "b", number, &mut owner);
        highest = owner.keys().copied().max().unwrap_or(0);
    }
    // The same native object in two windows is two elements with two numbers.
    assert_ne!(
        n_of(&refs, "a", refs.latest("a").expect("a").number, "kept"),
        n_of(&refs, "b", refs.latest("b").expect("b").number, "kept")
    );
    // After an expiry nothing carries over and nothing is reused.
    refs.expire("a", Expiry::Epoch);
    let number = snap(&mut tree, &mut refs, "a");
    let after: BTreeSet<u64> = numbers(&refs, "a", number)
        .into_iter()
        .map(|(_, n)| n)
        .collect();
    assert!(
        after.iter().all(|n| *n > highest),
        "{after:?} reuses a number at or below {highest}"
    );
}

#[test]
fn same_native_object_keeps_its_number() {
    let v0 = el("window", "W").obj(1).kids(vec![
        el("button", "Save").obj(10).at(0.0, 0.0),
        el("button", "Open").obj(11),
    ]);
    let v1 = el("window", "W").obj(1).kids(vec![
        el("link", "Open").obj(11),
        el("button", "Save as").obj(10).at(50.0, 0.0),
        el("button", "Save").obj(12).at(0.0, 0.0),
    ]);
    let mut tree = Tree::default().window("w", 1, vec![v0, v1]);
    let mut refs = RefRegistry::default();
    let g1 = snap(&mut tree, &mut refs, "w");
    tree.show("w", 1);
    let g2 = snap(&mut tree, &mut refs, "w");
    assert_eq!(
        n_of(&refs, "w", g2, "Save as"),
        n_of(&refs, "w", g1, "Save"),
        "retitled and moved, same object"
    );
    assert_eq!(
        n_of(&refs, "w", g2, "Open"),
        n_of(&refs, "w", g1, "Open"),
        "a new role on the same object"
    );
    assert_eq!(n_of(&refs, "w", g2, "W"), n_of(&refs, "w", g1, "W"));
    let lookalike = n_of(&refs, "w", g2, "Save");
    assert!(
        numbers(&refs, "w", g1).iter().all(|(_, n)| *n != lookalike),
        "a lookalike object never takes a number"
    );
}

#[test]
fn role_and_native_id_keeps_its_number_when_object_recreated() {
    let v0 = el("window", "W").obj(1).kids(vec![
        el("textfield", "Email").id("email").obj(20),
        el("button", "Go").id("go").obj(21),
        el("button", "Plain").obj(22),
    ]);
    let v1 = el("window", "W").obj(1).kids(vec![
        el("textfield", "Email (required)").id("email").obj(30),
        el("button", "Go").id("go").obj(31),
        el("button", "Go again").id("go").obj(32),
        el("link", "Email link").id("email").obj(33),
        el("button", "Plain").obj(34),
    ]);
    let mut tree = Tree::default().window("w", 1, vec![v0, v1]);
    let mut refs = RefRegistry::default();
    let g1 = snap(&mut tree, &mut refs, "w");
    tree.show("w", 1);
    let g2 = snap(&mut tree, &mut refs, "w");
    let before: BTreeSet<u64> = numbers(&refs, "w", g1)
        .into_iter()
        .map(|(_, n)| n)
        .collect();
    assert_eq!(
        n_of(&refs, "w", g2, "Email (required)"),
        n_of(&refs, "w", g1, "Email"),
        "same role and native id"
    );
    for fresh in ["Go", "Go again", "Email link", "Plain"] {
        let n = n_of(&refs, "w", g2, fresh);
        assert!(!before.contains(&n), "{fresh}: an ambiguous match (two new `go` buttons), another role, or no native id gets a new number");
    }
}

/// An element without a native object gets a new number at every read. Its newest token is found
/// by evidence, and two elements with the same evidence are never picked between.
#[test]
fn the_newest_token_follows_one_element_and_never_a_twin() {
    let toolbar = |titles: &[&str]| {
        el("window", "W")
            .obj(1)
            .kids(titles.iter().map(|title| el("button", title)).collect())
    };
    let mut tree = Tree::default().window(
        "w",
        1,
        vec![
            toolbar(&["Send"]),
            toolbar(&["New", "Send"]),
            toolbar(&["Send", "Send"]),
        ],
    );
    let mut refs = RefRegistry::default();
    let first = snap(&mut tree, &mut refs, "w");
    let send = refs
        .generation("w", first)
        .and_then(|g| g.position(n_of(&refs, "w", first, "Send")))
        .expect("Send");
    let found = Resolved {
        window: "w".to_owned(),
        generation: first,
        index: send,
        live: refs.generation("w", first).expect("generation").entries[send]
            .read
            .clone(),
    };
    tree.show("w", 1);
    let moved = snap(&mut tree, &mut refs, "w");
    let n = n_of(&refs, "w", moved, "Send");
    assert_eq!(refs.newest_token(&found), Some(format!("s{moved}:e{n}")));
    tree.show("w", 2);
    snap(&mut tree, &mut refs, "w");
    assert_eq!(refs.newest_token(&found), None);
}

/// The element is still alive under its handle but missing from the newest read. An element that
/// only may be the same one is not it.
#[test]
fn the_newest_token_never_moves_to_a_lookalike() {
    let button = |title: &str| el("button", title);
    let cases = [
        (
            "an unread label",
            vec![button("").unread_title()],
            button("Delete"),
        ),
        (
            "a label the newest read could not see",
            vec![button("Send")],
            button("").unread_title(),
        ),
        (
            "another native object",
            vec![button("Send").obj(10)],
            button("Send").obj(11),
        ),
        (
            "one of two alike",
            vec![button("Send"), button("Send")],
            button("Send"),
        ),
    ];
    for (why, before, after) in cases {
        let window = |kids: Vec<_>| el("window", "W").obj(1).kids(kids);
        let mut tree = Tree::default().window("w", 1, vec![window(before), window(vec![after])]);
        let mut refs = RefRegistry::default();
        let first = snap(&mut tree, &mut refs, "w");
        let found = Resolved {
            window: "w".to_owned(),
            generation: first,
            index: 1,
            live: refs.generation("w", first).expect("generation").entries[1]
                .read
                .clone(),
        };
        tree.show("w", 1);
        snap(&mut tree, &mut refs, "w");
        assert_eq!(refs.newest_token(&found), None, "{why}");
    }
}
