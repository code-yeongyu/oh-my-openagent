//! The heartbeat of the hooks' thread. Windows waits for a hook that does not answer, passes the
//! event on and then drops the hook without telling anyone, so a guard cannot ask whether its
//! hooks still work. It can only know that their thread was never away for long enough.

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum End {
    Over,
    Lost,
    ThreadEnded,
}

/// Returns at a beat at which the hooks have nothing left to do, or once the beat was lost: none came
/// for `lost_after`, two were further apart than that (the watcher can be held up together with the
/// thread it watches), or the thread ended.
pub fn wait_for_loss(
    beats: &Receiver<Instant>,
    lost_after: Duration,
    is_over: impl Fn(Instant) -> bool,
) -> End {
    let mut last: Option<Instant> = None;
    loop {
        let beat = match beats.recv_timeout(lost_after) {
            Ok(beat) => beat,
            Err(RecvTimeoutError::Timeout) => return End::Lost,
            Err(RecvTimeoutError::Disconnected) => return End::ThreadEnded,
        };
        if last.is_some_and(|last| beat.duration_since(last) > lost_after) {
            return End::Lost;
        }
        if is_over(beat) {
            return End::Over;
        }
        last = Some(beat);
    }
}
