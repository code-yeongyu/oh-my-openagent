//! The loss limit against the hook timeout the user has.

use std::time::Duration;

use crate::guard::limit::{lost_after, HookTimeout};

const BEAT_MS: u32 = 50;

#[test]
fn a_lost_hook_is_noticed_under_every_timeout_or_the_guard_does_not_start() {
    let cases = [
        (HookTimeout::Default, Some(250)),
        (HookTimeout::Ms(300), Some(250)),
        (HookTimeout::Ms(5_000), Some(250)),
        (HookTimeout::Ms(200), Some(150)),
        (HookTimeout::Ms(150), Some(100)),
        (HookTimeout::Ms(149), None),
        (HookTimeout::Ms(0), None),
        (HookTimeout::Unreadable, None),
    ];
    for (timeout, expected) in cases {
        let limit = lost_after(timeout, BEAT_MS);
        assert_eq!(limit, expected.map(Duration::from_millis), "{timeout:?}");
    }
}
