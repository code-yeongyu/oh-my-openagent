mod kit;
mod reads;
mod settle;

use super::seam::UiaServer;
use super::WinUia;
use omo_computer_core::backend::SettleSource;

/// Unrelated callbacks must not reset the deadline. Only a full wait proves silence.
pub(super) fn wait_for(
    uia: &mut WinUia<impl UiaServer>,
    (window, kind): (&str, &str),
    timeout_ms: u64,
) -> Option<u64> {
    let start = uia.server().now_ms();
    let deadline = start.saturating_add(timeout_ms);
    while uia.server().now_ms() < deadline {
        let Some(event) = uia.wait_event(deadline).expect("settle feed") else {
            assert!(uia.server().now_ms() >= deadline, "feed closed early");
            return None;
        };
        let matches = event.kind == kind
            || event
                .kind
                .split_once(':')
                .is_some_and(|(category, _)| category == kind);
        if event.window == window && matches {
            let elapsed = uia.server().now_ms().saturating_sub(start);
            assert!(elapsed <= timeout_ms, "callback arrived after the deadline");
            return Some(elapsed);
        }
    }
    None
}
