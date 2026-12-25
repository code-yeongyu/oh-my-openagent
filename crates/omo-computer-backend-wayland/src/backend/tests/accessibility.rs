//! The windows and their trees over a real accessibility bus.

use omo_computer_backend_atspi::{Bus as _, LiveBus, ObjectId};

use super::*;
use crate::peers::accessibility::Accessibility;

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
