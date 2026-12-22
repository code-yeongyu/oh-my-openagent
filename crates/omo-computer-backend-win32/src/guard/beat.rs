//! The heartbeat of the hooks' thread. Windows waits for a hook that does not answer, passes the
//! event on and then drops the hook without telling anyone, so a guard cannot ask whether its
//! hooks still work. It can only know that their thread was never away for long enough.

use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

/// Returns once the beat was lost: none came for `lost_after`, two were further apart than that
/// (the watcher can be held up together with the thread it watches), or the thread ended.
pub fn wait_for_loss(beats: &Receiver<Instant>, lost_after: Duration) {
    let mut last: Option<Instant> = None;
    while let Ok(beat) = beats.recv_timeout(lost_after) {
        if last.is_some_and(|last| beat.duration_since(last) > lost_after) {
            return;
        }
        last = Some(beat);
    }
}
