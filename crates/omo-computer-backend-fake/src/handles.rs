//! The long-lived handles the fake hands out: epoch source, presence, stop listener and the
//! observer-event source. Each shares the backend's state; none reads the host.

use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use omo_computer_core::backend::{
    AxEvent, AxEventSource, BackendResult, Colour, EpochChange, EpochSource, Holds, Presence,
    Refusal, StopListener, PRESENCE_UNAVAILABLE,
};

use omo_computer_core::error::{EngineCode, Reason};

use crate::backend::{FakeBackend, StopPathScript};
use crate::clock::FakeClock;
use crate::sink::RecordingSink;
use crate::state::FakeState;
use crate::timeline;

fn lock(shared: &Arc<Mutex<FakeState>>) -> MutexGuard<'_, FakeState> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct FakeEpochSource {
    shared: Arc<Mutex<FakeState>>,
}

impl FakeEpochSource {
    pub const fn new(shared: Arc<Mutex<FakeState>>) -> Self {
        Self { shared }
    }
}

impl EpochSource for FakeEpochSource {
    fn next_change(&mut self) -> BackendResult<Option<EpochChange>> {
        Ok(lock(&self.shared).epochs.pop_front())
    }
}

/// Showing and hiding the overlay are side effects: each is one sink line.
pub struct FakePresence {
    shared: Arc<Mutex<FakeState>>,
    clock: FakeClock,
    sink: RecordingSink,
    colour: Option<Colour>,
}

impl FakePresence {
    pub const fn new(shared: Arc<Mutex<FakeState>>, clock: FakeClock, sink: RecordingSink) -> Self {
        Self {
            shared,
            clock,
            sink,
            colour: None,
        }
    }
}

impl Presence for FakePresence {
    fn set_colour(&mut self, colour: Colour) {
        self.colour = Some(colour);
    }

    fn is_up(&mut self) -> bool {
        let state = lock(&self.shared);
        state
            .presence_lost_at
            .is_none_or(|at| state.elapsed(&self.clock) < at)
    }

    fn show(&mut self) -> BackendResult<()> {
        let mut state = lock(&self.shared);
        if let Some(ms) = state.presence_hangs_ms.take() {
            drop(state);
            self.clock.advance(ms);
            return Err(PRESENCE_UNAVAILABLE);
        }
        state.presence_colour = self.colour;
        state.presence_lost_at = state
            .presence_lost_at
            .filter(|at| state.elapsed(&self.clock) < *at);
        drop(state);
        self.sink.record("presence show".to_owned());
        Ok(())
    }

    fn hide(&mut self) -> BackendResult<()> {
        self.sink.record("presence hide".to_owned());
        Ok(())
    }
}

impl FakeBackend {
    /// The shown surface goes away by itself once the scenario ran `t_ms`; a later show brings it back.
    pub fn lose_presence_at(&self, t_ms: u64) {
        lock(&self.shared).presence_lost_at = Some(t_ms);
    }

    /// The next show waits `ms` for a surface that does not answer, and then gives up.
    pub fn hang_presence(&self, ms: u64) {
        lock(&self.shared).presence_hangs_ms = Some(ms);
    }

    /// The colour the surface had when it was last shown.
    #[must_use]
    pub fn presence_colour(&self) -> Option<Colour> {
        lock(&self.shared).presence_colour
    }
}

/// The keys and buttons the engine pressed on the fake. Releasing one is a sink line of its own.
pub struct FakeHolds {
    shared: Arc<Mutex<FakeState>>,
    sink: RecordingSink,
}

impl FakeHolds {
    pub const fn new(shared: Arc<Mutex<FakeState>>, sink: RecordingSink) -> Self {
        Self { shared, sink }
    }
}

impl Holds for FakeHolds {
    fn release(&mut self, done: Sender<()>) {
        for label in std::mem::take(&mut lock(&self.shared).engine_down) {
            self.sink.record(format!("released {label}"));
        }
        let _ = done.send(());
    }
}

pub struct FakeStopListener {
    shared: Arc<Mutex<FakeState>>,
    script: StopPathScript,
    // --- Row 21 (review L5): this listener's own press queue. ---
    queue: Arc<std::sync::atomic::AtomicBool>,
}

/// Row 21 (review L5): a pending press goes to the queues of the listeners alive now.
fn deliver_presses(state: &mut FakeState) {
    state.stop_queues.retain(|queue| queue.strong_count() > 0);
    if std::mem::take(&mut state.stop_pressed) {
        for queue in state
            .stop_queues
            .iter()
            .filter_map(std::sync::Weak::upgrade)
        {
            queue.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
}

impl FakeStopListener {
    pub fn new(shared: Arc<Mutex<FakeState>>, script: StopPathScript) -> Self {
        let queue = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            // A press made before this listener existed belongs to the listeners before it.
            let mut state = lock(&shared);
            deliver_presses(&mut state);
            state.stop_queues.push(Arc::downgrade(&queue));
        }
        Self {
            shared,
            script,
            queue,
        }
    }
}

impl StopListener for FakeStopListener {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        if self.script == StopPathScript::Deaf {
            return Err(Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf));
        }
        let mut state = lock(&self.shared);
        if let Some(fault) = state.stop_fault() {
            return Err(fault);
        }
        state.stop_polls += 1;
        deliver_presses(&mut state);
        Ok(self.queue.swap(false, std::sync::atomic::Ordering::SeqCst))
    }
}

pub struct FakeAxEvents {
    shared: Arc<Mutex<FakeState>>,
    clock: FakeClock,
}

impl FakeAxEvents {
    pub const fn new(shared: Arc<Mutex<FakeState>>, clock: FakeClock) -> Self {
        Self { shared, clock }
    }
}

impl AxEventSource for FakeAxEvents {
    fn next_event(&mut self) -> BackendResult<Option<AxEvent>> {
        let mut state = lock(&self.shared);
        let elapsed = state.elapsed(&self.clock);
        let from = state.ax_event_pos;
        let Some(index) =
            timeline::next_due(&state.scenario.ax_notification_timeline, from, elapsed)
        else {
            return Ok(None);
        };
        state.ax_event_pos = index + 1;
        Ok(state
            .scenario
            .ax_notification_timeline
            .get(index)
            .map(|event| AxEvent {
                kind: event.kind.clone(),
                window: event.window.clone(),
            }))
    }
}
