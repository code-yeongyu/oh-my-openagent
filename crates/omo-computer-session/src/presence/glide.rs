//! The cursor's path as the screen shows it: the motion plan of one report, laid over the displays and
//! handed to the backend's overlay sample by sample. The input waits for the plan, never for the overlay.

use std::time::Duration;

use omo_computer_core::backend::cursor::CursorSample;
use omo_computer_core::params::Point;
use omo_computer_core::results::{CursorTraceAction, DisplayInfo};

use super::look::Action;
use super::motion::{Display, Plan, Report};
use super::units::{PixelPoint, PixelRect, RefreshRate, Scale};
use crate::reservation::AFTER_REPORT_MS;
use crate::Session;

/// The time between two samples. No backend says how fast its displays refresh.
pub(crate) const FRAME_MS: u64 = 16;
const REFRESH_HZ: f64 = 60.0;

impl From<Action> for CursorTraceAction {
    fn from(action: Action) -> Self {
        match action {
            Action::Idle => Self::Idle,
            Action::Navigate => Self::Navigate,
            Action::Click => Self::Click,
            Action::Drag => Self::Drag,
            Action::Scroll => Self::Scroll,
            Action::Text => Self::Text,
            Action::Key => Self::Key,
        }
    }
}

fn display_at(displays: &[DisplayInfo], at: Point) -> Option<&DisplayInfo> {
    displays.iter().find(|display| {
        let b = display.bounds;
        (b.x..b.x + b.width).contains(&at.x) && (b.y..b.y + b.height).contains(&at.y)
    })
}

/// One report's plan. It runs in the desktop's points times the scale of the display it ends on, so a
/// path between two displays is one path.
pub(crate) struct Glide {
    plan: Plan,
    scale: f64,
    displays: Vec<DisplayInfo>,
}

impl Glide {
    /// `None` when the point is on no display, or the display has no usable scale.
    pub(crate) fn new(
        displays: Vec<DisplayInfo>,
        (from, to): (Option<Point>, Point),
        action: Action,
        (at_ms, reduced_motion): (u64, bool),
    ) -> Option<Self> {
        let target = display_at(&displays, to)?;
        let scale = target.scale;
        let pixels = |point: Point| PixelPoint {
            x: point.x * scale,
            y: point.y * scale,
        };
        let from = from.unwrap_or(to);
        let report = Report {
            to: pixels(to),
            action,
            at_ms: at_ms as f64,
        };
        let shown_on = Display {
            scale: Scale::new(scale).ok()?,
            refresh: RefreshRate::new(REFRESH_HZ).ok()?,
            reduced_motion,
        };
        let mut plan = Plan::new(pixels(from), &report, &shown_on);
        if display_at(&displays, from) == Some(target) {
            let b = target.bounds;
            let far = pixels(Point {
                x: b.x + b.width,
                y: b.y + b.height,
            });
            plan = plan.bounded_by(PixelRect {
                min: pixels(Point { x: b.x, y: b.y }),
                max: PixelPoint {
                    x: far.x - 1.0,
                    y: far.y - 1.0,
                },
            });
        }
        Some(Self {
            plan,
            scale,
            displays,
        })
    }

    /// Where the cursor is at `now_ms`; `None` between two displays.
    pub(crate) fn at(&self, now_ms: u64) -> Option<CursorSample> {
        let position = self.plan.at(now_ms as f64).position;
        let point = Point {
            x: position.x / self.scale,
            y: position.y / self.scale,
        };
        let display = display_at(&self.displays, point)?;
        Some(CursorSample {
            display: display.id.clone(),
            x: (point.x - display.bounds.x) * display.scale,
            y: (point.y - display.bounds.y) * display.scale,
            action: self.plan.action.into(),
        })
    }
}

impl Session {
    /// The path of the latest report to `to`; `None` when nothing here could draw it. The overlay
    /// starts now if none is up.
    pub(crate) fn glide_to(
        &mut self,
        (from, to): (Option<Point>, Point),
        at_ms: u64,
        reduced_motion: bool,
    ) -> Option<Glide> {
        let badge = self.cursor_reports()?.latest()?.badge;
        if !self.prepare_cursor() {
            return None;
        }
        let displays = self.backend.displays().ok()?;
        Glide::new(displays, (from, to), badge, (at_ms, reduced_motion))
    }

    /// A report that moves nothing changes only the badge of the mark, where it is.
    pub(crate) fn draw_badge(&mut self) {
        let cursor = self.opened.as_ref().and_then(|open| open.cursor.as_ref());
        let Some(cursor) = cursor else {
            return;
        };
        let Some(report) = cursor.reader().latest() else {
            return;
        };
        if let Some(mark) = cursor.mark.clone() {
            self.draw_cursor(Some(CursorSample {
                action: report.badge.into(),
                ..mark
            }));
        }
    }

    /// Offers `sample`, and notes what the overlay has shown since the last look. Never waits.
    pub(crate) fn draw_cursor(&mut self, sample: Option<CursorSample>) {
        let cursor = self.opened.as_mut().and_then(|open| open.cursor.as_mut());
        let (Some(cursor), Some(surface)) = (cursor, self.backend.cursor()) else {
            return;
        };
        if let Some(sample) = sample {
            surface.offer(&sample);
            cursor.mark = Some(sample);
            cursor.used_ms = Some(self.funnel.control.now_ms());
        }
        if let Some(frame) = surface.drawn() {
            cursor.reader().record_drawn(frame);
        }
    }

    fn note_cursor_used(&mut self) {
        let now = self.funnel.control.now_ms();
        if let Some(cursor) = self.opened.as_mut().and_then(|open| open.cursor.as_mut()) {
            cursor.used_ms = Some(now);
        }
    }

    /// Has the overlay ready for the path the next input will take. `false` without an overlay, and for
    /// a user who hides the cursor.
    pub(crate) fn prepare_cursor(&mut self) -> bool {
        if !self.opened.as_ref().is_some_and(|open| open.show_cursor) {
            return false;
        }
        let colour = self.funnel.control.presence.colour;
        let (Some(colour), Some(surface)) = (colour, self.backend.cursor()) else {
            return false;
        };
        surface.begin(colour);
        self.note_cursor_used();
        true
    }

    /// Ends a cursor that was not moved for [`AFTER_REPORT_MS`]: the agent is done, or waits for something. Under a
    /// lease it stays, because the border is on the same overlay. Answers the time left.
    pub(crate) fn expire_cursor(&mut self) -> Option<Duration> {
        let cursor = self.opened.as_ref()?.cursor.as_ref()?;
        let until = cursor.used_ms?.saturating_add(AFTER_REPORT_MS);
        if self.funnel.control.presence.is_shown() {
            return None;
        }
        let left = until.saturating_sub(self.funnel.control.now_ms());
        if left == 0 {
            self.clear_cursor();
            return None;
        }
        Some(Duration::from_millis(left))
    }

    pub(crate) fn clear_cursor(&mut self) {
        if let Some(cursor) = self.opened.as_mut().and_then(|open| open.cursor.as_mut()) {
            cursor.mark = None;
            cursor.used_ms = None;
        }
        if let Some(surface) = self.backend.cursor() {
            surface.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use omo_computer_core::listing::Rect;

    use super::*;

    /// The arc bends to one side, which at an edge of the display is off it.
    #[test]
    fn a_path_along_any_edge_of_a_display_stays_on_it() {
        let display = DisplayInfo {
            id: "2".to_owned(),
            bounds: Rect {
                x: -800.0,
                y: 100.0,
                width: 800.0,
                height: 600.0,
            },
            scale: 2.0,
            primary: true,
            truncated: None,
        };
        let at = |x: f64, y: f64| Point { x, y };
        let (left, right, top, bottom) = (-800.0, -0.5, 100.0, 699.5);
        let corners = [
            at(left, top),
            at(right, top),
            at(right, bottom),
            at(left, bottom),
        ];
        for index in 0..corners.len() {
            let (from, to) = (corners[index], corners[(index + 1) % corners.len()]);
            for ends in [(Some(from), to), (Some(to), from)] {
                let displays = vec![display.clone()];
                let glide = Glide::new(displays, ends, Action::Click, (0, false)).expect("a path");
                for ms in 0..=450 {
                    assert!(glide.at(ms).is_some(), "{ends:?} at {ms} ms");
                }
            }
        }
    }

    #[test]
    fn a_point_on_no_display_has_no_path() {
        let nowhere = Point { x: 1.0, y: 1.0 };
        assert!(Glide::new(Vec::new(), (None, nowhere), Action::Click, (0, false)).is_none());
    }
}
