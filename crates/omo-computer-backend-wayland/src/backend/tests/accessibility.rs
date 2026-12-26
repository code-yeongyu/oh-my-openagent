//! The windows and their trees over a real accessibility bus.

use omo_computer_backend_atspi::{AtspiTree, Bus as _, LiveBus, ObjectId, Toplevels};

use super::*;
use crate::peers::accessibility::Accessibility;
use crate::windows::TreeWindows;

/// What one read of the text returns at most.
const TEXT_LIMIT: i32 = 4_096;

#[test]
fn a_text_of_unknown_length_is_read_up_to_the_limit() {
    let session = Bus::start();
    let desktop = Accessibility::start(&session);
    let mut bus = LiveBus::new(session.address.clone());
    let text = ObjectId {
        bus: desktop.name(),
        path: "/text".to_owned(),
    };
    for (count, end) in [(-1, TEXT_LIMIT), (i32::MAX, TEXT_LIMIT), (3, 3), (0, 0)] {
        desktop.text.change(|text| text.count = count);
        let read = in_the_end("a text", || bus.text(&text).ok());
        assert_eq!(
            read.len(),
            usize::try_from(end).expect("a length"),
            "{count}"
        );
        assert_eq!(desktop.text.lock().asked.last(), Some(&(0, end)), "{count}");
    }
}

/// The desktop gives neither window a place, but it names the accessible object of each.
#[test]
fn two_windows_with_one_title_are_each_read_as_their_own() {
    let session = Bus::start();
    let desktop = Accessibility::start(&session);
    let live = || LiveBus::new(session.address.clone());
    let mut tree = AtspiTree::new(live(), TreeWindows(Toplevels::new(live())));
    for (path, description) in [("/one", "first"), ("/two", "second")] {
        let window = format!("{}{path}", desktop.name());
        let root = in_the_end("a tree", || tree.root(&window).ok());
        assert_eq!(root.node.description.as_deref(), Some(description));
    }
}
