//! The stop listener and a lease's guard in a process of their own, as an engine has them.

use std::sync::Arc;
use std::time::{Duration, Instant};

use omo_computer_backend_macos::guard::MacInputGuard;
use omo_computer_core::backend::input_guard::{GuardPolicy, InputGuard};
use omo_computer_core::backend::{BackendClock, StopListener};

use super::guard_process::{freeze, said, TAG};
use super::post;
use super::stop_cases::{CHORD_FLAGS, ESCAPE};

struct Uptime(Instant);

impl BackendClock for Uptime {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn wait_ms(&self, ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// Arms the listener and answers one line per command until its input closes.
pub fn serve() -> Result<(), String> {
    let clock = Arc::new(Uptime(Instant::now()));
    let mut guard = MacInputGuard::open();
    let path = guard.stop_path();
    let mut listener = path.listen(Arc::clone(&clock) as _);
    println!("armed");
    for line in std::io::stdin().lines() {
        match line.map_err(|error| error.to_string())?.as_str() {
            "poll" => println!("{}", said(listener.poll_stop())),
            "reason" => println!("{:?}", path.deaf_reason()),
            "start" => {
                listener = path.listen(Arc::clone(&clock) as _);
                println!("started");
            }
            "lease" => {
                let policy = GuardPolicy {
                    engine_tag: Some(TAG.cast_unsigned()),
                    hold: true,
                };
                println!("{:?}", guard.arm(policy));
            }
            "lease-poll" => println!("{}", said(guard.poll())),
            "disarm" => {
                let _signal = guard.disarm();
                println!("disarmed");
            }
            "send-chord" => println!("{:?}", post::stroke(ESCAPE, TAG, CHORD_FLAGS)),
            "freeze" => println!("{:?}", freeze(c"omo-computer-stop")),
            other => return Err(format!("unknown command {other}")),
        }
    }
    Ok(())
}
