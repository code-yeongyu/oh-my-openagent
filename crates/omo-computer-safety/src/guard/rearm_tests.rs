//! Arming the stop path again never costs a press: the armed listener is read before the backend is
//! asked for another.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use omo_computer_core::backend::{Backend, BackendResult, Refusal, StopListener};
use omo_computer_core::error::EngineCode;

use super::{Clock, Guard, OwnProcess};
use crate::latch::SuspendReason;
use crate::marker::MemoryMarker;
use crate::stop_path::{StopPolicy, Transport};
use crate::supervisor::{NoHolds, Supervisor};
use crate::timing::RE_ARM_LADDER_MS;

/// A desktop whose listeners share one press, as the Wayland portal's do: making a listener clears
/// it, and a listener that is lost says so once.
#[derive(Default)]
struct ClearsOnArm {
    is_pressed: Arc<AtomicBool>,
    is_lost: Arc<AtomicBool>,
    made: usize,
}

struct SharedPress {
    is_pressed: Arc<AtomicBool>,
    is_lost: Arc<AtomicBool>,
}

impl StopListener for SharedPress {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        if self.is_lost.swap(false, Ordering::SeqCst) {
            return Err(Refusal::bare(EngineCode::StopPathUnavailable));
        }
        Ok(self.is_pressed.swap(false, Ordering::SeqCst))
    }
}

impl Backend for ClearsOnArm {
    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.made += 1;
        self.is_pressed.store(false, Ordering::SeqCst);
        Ok(Box::new(SharedPress {
            is_pressed: Arc::clone(&self.is_pressed),
            is_lost: Arc::clone(&self.is_lost),
        }))
    }
}

#[test]
fn a_restart_reads_the_armed_listener_before_the_backend_makes_another() {
    let mut backend = ClearsOnArm::default();
    let mut guard = Guard::in_memory();
    assert!(!guard.start_on(&mut backend).suspended);
    backend.is_pressed.store(true, Ordering::SeqCst);
    let status = guard.start_on(&mut backend);
    assert!(status.suspended);
    assert_eq!(status.reason.as_deref(), Some("hotkey"));
}

/// A re-arm that is due has no listener left to read: `observe` asks for a new one only after the
/// last poll of the old one failed. While one is armed, its press is read and nothing is made.
#[test]
fn observing_never_makes_a_listener_while_one_is_armed() {
    let mut backend = ClearsOnArm::default();
    let clock = Arc::new(AtomicU64::new(0));
    let supervisor = Supervisor::new(
        Box::new(MemoryMarker::default()),
        StopPolicy::default_for(Transport::Local),
    );
    let mut guard = Guard::new(
        supervisor,
        Box::new(OwnProcess::default()),
        Box::new(SharedClock(Arc::clone(&clock))),
    );
    guard.start_on(&mut backend);
    let observe = |guard: &mut Guard, backend: &mut ClearsOnArm| {
        guard.observe(&mut || backend.stop_listener(), &mut NoHolds);
    };
    backend.is_lost.store(true, Ordering::SeqCst);
    observe(&mut guard, &mut backend);
    assert_eq!(backend.made, 1, "lost, and the re-arm is not due");
    clock.store(RE_ARM_LADDER_MS[0], Ordering::SeqCst);
    observe(&mut guard, &mut backend);
    assert_eq!(backend.made, 2, "re-armed");
    clock.fetch_add(60_000, Ordering::SeqCst);
    backend.is_pressed.store(true, Ordering::SeqCst);
    observe(&mut guard, &mut backend);
    assert_eq!(backend.made, 2);
    assert_eq!(guard.latch(), Some(SuspendReason::Hotkey));
}

struct SharedClock(Arc<AtomicU64>);

impl Clock for SharedClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}
