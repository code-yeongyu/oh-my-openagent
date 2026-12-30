//! Report and wait for the same visible point, before taking the interaction lock.

use omo_computer_core::backend::{BackendClock, Route, WindowFilter};
use omo_computer_core::listing::{Placement, WindowInfo};
use omo_computer_core::methods::Method;
use omo_computer_core::params::{Point, ReportMode};
use omo_computer_core::session_state::Tristate;

use super::Admitted;
use crate::intervention::MidSend;
use crate::presence::motion::Travel;
use crate::presence::units::Points;
use crate::presence::{Glide, FRAME_MS};
use crate::Session;

fn visible(windows: &[WindowInfo], id: &str, point: Point) -> bool {
    windows
        .iter()
        .filter(|window| {
            let b = window.bounds;
            window.is_on_screen
                && !window.minimized
                && window.placement != Placement::Other
                && (b.x..b.x + b.width).contains(&point.x)
                && (b.y..b.y + b.height).contains(&point.y)
        })
        .min_by_key(|window| window.z)
        .is_some_and(|top| top.id == id && top.placement == Placement::Current)
}

impl Session {
    pub(super) fn cursor_aim(&mut self, call: &Admitted<'_>) -> Option<Point> {
        if !matches!(
            call.mutation.method,
            Method::Click | Method::Scroll | Method::Drag
        ) {
            return None;
        }
        let point = *call.mutation.call.points.first()?;
        // Legacy calls keep their original intent and do not sample extra backend state.
        if call.report_mode == ReportMode::Null || call.route == Route::ForegroundHid {
            return Some(point);
        }
        let Route::BackgroundWindow { window } = &call.route else {
            return None;
        };
        let state = crate::session_state::sample(self.backend.as_ref());
        if state.display_asleep == Tristate::Known(true)
            || state.screen_locked == Tristate::Known(true)
        {
            return None;
        }
        let listing = self.backend.windows(&WindowFilter::default()).ok()?;
        visible(&listing.windows, window, point).then_some(point)
    }

    pub(super) fn wait_for_landing(
        &mut self,
        call: &Admitted<'_>,
        previous: Option<Point>,
        aim: Option<Point>,
    ) -> Option<MidSend> {
        if call.report_mode == ReportMode::Null {
            return None;
        }
        let Some(to) = aim else {
            // Typing and a click nobody can see show their badge and wait for nothing.
            if matches!(call.mutation.method, Method::Click | Method::TypeText) {
                self.draw_badge();
            }
            return None;
        };
        let clock = self.backend.clock()?;
        let reported = clock.now_ms();
        // Frame admission already converted backing pixels to logical desktop points.
        // Without a previous mark, fade in at the destination instead of inventing an origin.
        let distance = previous.map_or(0.0, |from| (to.x - from.x).hypot(to.y - from.y));
        let fade = previous.is_none() || self.backend.reduced_motion();
        let travel = Travel::from_rest(Points(distance), fade);
        // The shipped table bounds travel to 450 ms. Never round down to an early send.
        let arrival = reported.saturating_add(travel.duration_ms().ceil() as u64);
        match self.glide_to((previous, to), reported, fade) {
            Some(glide) => self.wait_drawing(&glide, arrival),
            None => {
                let now = self.backend.clock().map_or(arrival, BackendClock::now_ms);
                self.wait_guarded(arrival.saturating_sub(now));
            }
        }
        // The ordinary pre-send attribution window can be shorter than a glide.
        (travel != Travel::Place).then_some(MidSend {
            pid: call.admission.pid?,
            since_ms: reported,
            policy: call.policy,
        })
    }

    /// Waits like [`Self::wait_guarded`] until `arrival` and draws the path meanwhile. The overlay is
    /// never waited for, so the input goes out at `arrival` whatever became of it.
    fn wait_drawing(&mut self, glide: &Glide, arrival: u64) {
        loop {
            let Some(now) = self.backend.clock().map(BackendClock::now_ms) else {
                return;
            };
            self.draw_cursor(glide.at(now));
            let left = arrival.saturating_sub(now);
            if left == 0 || self.funnel.control.cancel.is_requested() {
                return;
            }
            self.wait_guarded(left.min(FRAME_MS));
        }
    }
}
