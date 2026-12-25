//! The stop listener: a tap that only listens, for as long as the stop path is armed. It sits behind a
//! lease's guard, which withholds the chord from it and so hears the chord in its place.

use std::sync::Arc;

use omo_computer_core::backend::{BackendClock, BackendResult, Refusal, StopListener};
use omo_computer_core::capabilities::DeafReason;
use omo_computer_safety::rearm::{ReArm, ReArmStep};

use super::chord::StopLatch;
use super::duty::{Duty, Ear};
use super::seam::{Tap, TapServer};
use super::report::Report;
use super::DEAF;

type Clock = Arc<dyn BackendClock + Send + Sync>;

/// The stop chord of one session: what it is, and who listens for it.
pub struct StopPath<S> {
    server: S,
    latch: Arc<StopLatch>,
}

impl<S: TapServer + Clone> StopPath<S> {
    pub(super) const fn new(server: S, latch: Arc<StopLatch>) -> Self {
        Self { server, latch }
    }

    /// # Errors
    /// Deaf for a chord no key press can be; the chord that was set stays.
    pub fn set_chord(&self, chord: &str) -> BackendResult<()> {
        self.latch.set_chord(chord).then_some(()).ok_or(DEAF)
    }

    /// Arms a listener. One that cannot hear yet says so when it is polled.
    #[must_use]
    pub fn listen(&self, clock: Clock) -> MacStopListener<S> {
        let mut listener = MacStopListener {
            server: self.server.clone(),
            latch: Arc::clone(&self.latch),
            state: State::Lost(ReArm::begin(clock.now_ms())),
            clock,
        };
        if listener.may_hear() {
            listener.open();
        }
        listener.latch.set_tapless(!listener.has_tap());
        listener
    }

    /// Whether the user pressed the chord and the session has not read it yet.
    #[must_use]
    pub fn is_pressed(&self) -> bool {
        self.latch.is_pressed()
    }

    /// Why an armed listener cannot hear now.
    #[must_use]
    pub fn deaf_reason(&self) -> Option<DeafReason> {
        if self.server.hides_keys() {
            Some(DeafReason::SecureInputActive)
        } else if !self.server.is_trusted() || self.latch.is_tapless() {
            Some(DeafReason::HookInstallFailed)
        } else {
            None
        }
    }
}

enum State<T> {
    Listening {
        tap: T,
        report: Arc<Report>,
    },
    /// Told as deaf at least once before the ladder tries another tap.
    Lost(ReArm),
}

pub struct MacStopListener<S: TapServer> {
    server: S,
    latch: Arc<StopLatch>,
    state: State<S::Tap>,
    clock: Clock,
}

impl<S: TapServer> MacStopListener<S> {
    /// Without the grant a tap could raise a prompt, and secure input shows key presses to none.
    fn may_hear(&self) -> bool {
        self.server.is_trusted() && !self.server.hides_keys()
    }

    const fn has_tap(&self) -> bool {
        matches!(self.state, State::Listening { .. })
    }

    fn open(&mut self) {
        let report = Arc::new(Report::default());
        let ear = Ear::new(Arc::clone(&self.latch), Arc::clone(&report));
        if let Some(tap) = self.server.install(Duty::Listen(ear)) {
            self.state = State::Listening { tap, report };
        }
    }

    /// Drops a tap macOS turned off, one whose thread is gone, and one whose grant was taken back.
    fn notice_loss(&mut self) {
        if let State::Listening { tap, report } = &self.state {
            if report.is_lost() || !tap.is_live() || !self.server.is_trusted() {
                self.state = State::Lost(ReArm::begin(self.clock.now_ms()));
            }
        }
    }

    fn try_again(&mut self) {
        let State::Lost(mut ladder) = self.state else {
            return;
        };
        let now = self.clock.now_ms();
        match ladder.step(now) {
            ReArmStep::Wait | ReArmStep::Parked => {}
            ReArmStep::Attempt => {
                self.open();
                if !self.has_tap() {
                    ladder.failed(now);
                    self.state = State::Lost(ladder);
                }
            }
        }
    }
}

impl<S: TapServer> StopListener for MacStopListener<S> {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        // A press outlives the tap that heard it.
        if self.latch.take() {
            return Ok(true);
        }
        self.notice_loss();
        let may_hear = self.may_hear();
        if may_hear {
            self.try_again();
        }
        self.latch.set_tapless(!self.has_tap());
        if may_hear && self.has_tap() {
            Ok(false)
        } else {
            Err::<bool, Refusal>(DEAF)
        }
    }
}
