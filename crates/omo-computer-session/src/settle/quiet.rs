//! The quiet window: each event attributed to the window restarts the quiet timer; the watch
//! ends at `quietMs` of silence (`settled`), at the cap (`pending`), or at once when the
//! backend has no observer (`unsupported`). A loading indicator can appear without an event, so
//! silence under one is not quiet: the timer starts again when it clears, and an indicator still
//! shown at the cap answers `timeout`. Settled says the tree stopped changing, never that the
//! app finished.

use omo_computer_core::observation::{BusyIndicator, ObservationSettle, SettleOutcome};
use omo_computer_core::settle_profile::{RegimeNumbers, SettleRegime, SETTLE_PROFILE};

use super::feed::Feed;
use super::kinds::{is_navigation, is_page_load};

/// The quiet window and the cap of one settle, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bounds {
    pub quiet_ms: u64,
    pub cap_ms: u64,
}

impl From<RegimeNumbers> for Bounds {
    fn from(numbers: RegimeNumbers) -> Self {
        Self {
            quiet_ms: numbers.quiet_ms,
            cap_ms: numbers.cap_ms,
        }
    }
}

/// How the regime is picked while the window runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Picking {
    /// A read keeps the regime in force and the bounds it was given.
    Fixed(SettleRegime),
    /// A post-send settle starts `unchanged` and switches on what it sees.
    AfterInput,
}

/// What one settle answered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    pub outcome: SettleOutcome,
    pub regime: SettleRegime,
    pub quiet_ms: u64,
    pub waited_ms: u64,
    pub indicator: Option<BusyIndicator>,
    /// The kind of the last attributed event: the watch ran on notifications.
    pub last_event: Option<String>,
    /// The kind of the event that said a page finished loading.
    pub loaded: Option<String>,
}

impl Settled {
    /// A backend with no clock or no observer: nothing waited.
    #[must_use]
    pub const fn unsupported(regime: SettleRegime, quiet_ms: u64) -> Self {
        Self {
            outcome: SettleOutcome::Unsupported,
            regime,
            quiet_ms,
            waited_ms: 0,
            indicator: None,
            last_event: None,
            loaded: None,
        }
    }

    /// The target was still busy at the cap.
    #[must_use]
    pub const fn timeout(
        regime: SettleRegime,
        quiet_ms: u64,
        indicator: BusyIndicator,
        waited_ms: u64,
    ) -> Self {
        Self {
            outcome: SettleOutcome::Timeout,
            regime,
            quiet_ms,
            waited_ms,
            indicator: Some(indicator),
            last_event: None,
            loaded: None,
        }
    }

    /// The `settle` member of an `Observation` or an `ActionReport`.
    #[must_use]
    pub const fn wire(&self) -> ObservationSettle {
        ObservationSettle {
            outcome: self.outcome,
            indicator: self.indicator,
            quiet_ms: self.quiet_ms,
            waited_ms: self.waited_ms,
            regime: Some(self.regime),
        }
    }
}

/// Waits on `feed` for `window` to go quiet. Events of other windows do not restart the quiet
/// timer; a post-send settle switches to `changed` on the first attributed event and to
/// `navigation` on a navigation event, and never back.
pub fn quiet_window(
    feed: &mut dyn Feed,
    window: &str,
    bounds: Bounds,
    picking: Picking,
) -> Settled {
    let start = feed.now_ms();
    let mut regime = match picking {
        Picking::Fixed(regime) => regime,
        Picking::AfterInput => SettleRegime::Unchanged,
    };
    let mut bounds = bounds;
    let mut last_change = start;
    let mut last_event = None;
    let mut loaded = None;
    let mut indicator = None;
    loop {
        let now = feed.now_ms();
        if indicator.is_some() || now >= last_change.saturating_add(bounds.quiet_ms) {
            // An indicator the backend cannot read cannot hold the call: it reads as clear.
            indicator = feed.busy(window).unwrap_or_default();
            if indicator.is_some() {
                last_change = now;
            }
        }
        let quiet_end = last_change.saturating_add(bounds.quiet_ms);
        let deadline = start.saturating_add(bounds.cap_ms);
        // A backend may wake us after both boundaries.  The deadline is a hard cap:
        // do not report a quiet success when the required quiet window would have
        // extended beyond it.  Equality is still a complete quiet window.
        let ended = if indicator.is_some() {
            (now >= deadline).then_some(SettleOutcome::Timeout)
        } else if now >= deadline && quiet_end > deadline {
            Some(SettleOutcome::Pending)
        } else if now >= quiet_end {
            Some(SettleOutcome::Settled)
        } else {
            None
        };
        let wake = if indicator.is_some() {
            now.saturating_add(SETTLE_PROFILE.tick_ms)
        } else {
            quiet_end
        };
        // An observer that refuses ends the watch as `unsupported`, with the time it waited.
        let outcome = match ended {
            Some(outcome) => outcome,
            None => match feed.wait_event(wake.min(deadline)) {
                Err(_) => SettleOutcome::Unsupported,
                Ok(Some(event)) if event.window == window => {
                    last_change = feed.now_ms();
                    if picking == Picking::AfterInput {
                        regime = if regime == SettleRegime::Navigation || is_navigation(&event.kind)
                        {
                            SettleRegime::Navigation
                        } else {
                            SettleRegime::Changed
                        };
                        bounds = regime.numbers().into();
                    }
                    if is_page_load(&event.kind) {
                        loaded = Some(event.kind.clone());
                    }
                    last_event = Some(event.kind);
                    continue;
                }
                Ok(_) => continue,
            },
        };
        return Settled {
            outcome,
            regime,
            quiet_ms: bounds.quiet_ms,
            waited_ms: feed.now_ms().saturating_sub(start),
            indicator,
            last_event,
            loaded,
        };
    }
}
