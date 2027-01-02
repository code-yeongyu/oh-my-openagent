//! Which menu item opens a window, read from a scripted menu bar.

use omo_computer_core::ax::Slice;

use super::kit::item;
use crate::apps::menu::{opener, read, Item, MenuAx};
use crate::ax::seam::{Attributes, Element};
use crate::ax::tests::kit::{node, FakeAx};

const PID: u32 = 9;
const BAR: Element = 1;

impl MenuAx for FakeAx {
    fn command(&mut self, item: Element, _slice_ms: u64) -> Slice<Option<char>> {
        Slice::Read(self.commands.get(&item).copied())
    }
}

/// Menus 10, 20, .. of the bar; menu 20 holds the items 20_000 and up.
fn bar(menus: &[&[(&str, Option<char>)]]) -> FakeAx {
    let mut ax = FakeAx::default();
    let titles: Vec<Element> = (1..=menus.len() as u64).map(|n| n * 10).collect();
    ax.menu_bars.insert(PID, BAR);
    ax.add(BAR, node("AXMenuBar"), titles.clone());
    for (title, items) in titles.into_iter().zip(menus) {
        let elements: Vec<Element> = (0..items.len() as u64).map(|n| title * 1_000 + n).collect();
        ax.add(title, node("AXMenuBarItem"), vec![title + 1]);
        ax.add(title + 1, node("AXMenu"), elements.clone());
        for (element, (identifier, command)) in elements.into_iter().zip(*items) {
            let attributes = Attributes {
                identifier: Some((*identifier).to_owned()),
                enabled: Some(true),
                ..node("AXMenuItem")
            };
            ax.add(element, attributes, Vec::new());
            ax.commands.extend(command.map(|c| (element, c)));
        }
    }
    ax
}

#[test]
fn every_leaf_item_of_the_applications_menus_is_read() {
    // More items than one read returns; the last one opens the window.
    let mut file = vec![("other:", None); 70];
    file.push(("newDocument:", Some('N')));
    let mut ax = bar(&[&[("hide:", Some('H'))], &file]);
    ax.nodes.get_mut(&20_001).expect("item").1.push(99);
    let Slice::Read(items) = read(&mut ax, PID, 1_000) else {
        panic!("the menu bar answers");
    };
    let elements: Vec<Element> = items.iter().map(|i| i.element).collect();
    let leaves: Vec<Element> = (20_000..20_071).filter(|e| *e != 20_001).collect();
    assert_eq!(elements, leaves, "no Apple menu item, no submenu");
    assert_eq!(
        items.last(),
        Some(&item(20_070, 1, "newDocument:", Some('N')))
    );
}

#[test]
fn a_menu_bar_that_takes_too_long_is_not_read_in_part() {
    let mut ax = bar(&[
        &[],
        &[("newWindow:", None), ("other:", None), ("last:", None)],
    ]);
    ax.read_cost_ms = 100;
    assert_eq!(read(&mut ax, PID, 200), Slice::Hung);
    ax.now = 0;
    assert!(matches!(read(&mut ax, PID, 400), Slice::Read(items) if items.len() == 3));
}

#[test]
fn an_application_without_a_menu_bar_has_no_items() {
    assert_eq!(
        read(&mut FakeAx::default(), PID, 1_000),
        Slice::Read(Vec::new())
    );
}

#[test]
fn the_item_is_chosen_without_its_title() {
    let disabled = |item: Item| Item {
        enabled: false,
        ..item
    };
    let minimize = item(1, 6, "performMiniaturize:", Some('M'));
    let main_window = item(2, 6, "showMain:", Some('0'));
    let actual_size = item(3, 4, "zoomReset:", Some('0'));
    let new_window = item(4, 1, "newWindow:", None);
    let new_document = item(5, 1, "newDocument:", Some('T'));
    let command_n = item(6, 1, "dispatch:", Some('N'));
    let all = [
        &command_n,
        &new_document,
        &new_window,
        &actual_size,
        &main_window,
        &minimize,
    ];
    let without = |gone: &[Element]| {
        let left = all.iter().filter(|i| !gone.contains(&i.element));
        left.map(|i| (*i).clone()).collect::<Vec<_>>()
    };
    let closed = [disabled(new_window.clone()), command_n.clone()];
    let twice = [command_n.clone(), item(8, 2, "compose:", Some('N'))];
    for (case, items, expected) in [
        ("the main window comes back first", without(&[]), Some(2)),
        ("Command-0 elsewhere is a zoom", without(&[2]), Some(4)),
        ("then a document", without(&[2, 4]), Some(5)),
        ("then Command-N", without(&[2, 4, 5]), Some(6)),
        ("nothing else counts", without(&[2, 4, 5, 6]), None),
        ("a disabled item is passed over", closed.to_vec(), Some(6)),
        (
            "two items for one command are no choice",
            twice.to_vec(),
            None,
        ),
    ] {
        assert_eq!(opener(&items), expected, "{case}");
    }
}
