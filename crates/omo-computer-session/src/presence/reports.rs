//! A renderer's view of the latest admitted cursor intent for one open generation.

use std::sync::Arc;

use arc_swap::ArcSwapOption;
use omo_computer_core::backend::cursor::CursorSample;
use omo_computer_core::params::Point;

use super::look::Action;
use super::trace::Drawn;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CursorPlacement {
    /// An admitted point in the desktop coordinate space used by the input route.
    Aim(Point),
    /// Change the badge without starting a glide. `None` means no mark is positioned yet.
    BadgeOnly(Option<Point>),
}

/// An intent, not a delivery receipt. It never carries the contents of an action.
#[derive(Debug, Clone, PartialEq)]
pub struct CursorReport {
    pub colour: &'static str,
    pub badge: Action,
    pub placement: CursorPlacement,
}

/// A reader for one generation. Poll on the renderer's clock, not the dispatcher's.
#[derive(Clone)]
pub struct CursorReports {
    latest: Arc<ArcSwapOption<CursorReport>>,
    pub(super) drawn: std::sync::Weak<Drawn>,
}

impl CursorReports {
    /// A retained snapshot holds no lock and cannot delay the next offer.
    #[must_use]
    pub fn latest(&self) -> Option<Arc<CursorReport>> {
        self.latest.load_full()
    }
}

pub(crate) struct Publisher {
    pub(super) drawn: Arc<Drawn>,
    reader: CursorReports,
    colour: &'static str,
    point: Option<Point>,
    /// The sample offered to the overlay last.
    pub(super) mark: Option<CursorSample>,
    /// When the overlay was last asked to show the cursor; `None` when there is nothing to end.
    pub(super) used_ms: Option<u64>,
}

impl Publisher {
    pub(crate) fn new(colour: &'static str) -> Self {
        let drawn = Arc::new(Drawn::default());
        Self {
            reader: CursorReports {
                latest: Arc::new(ArcSwapOption::empty()),
                drawn: Arc::downgrade(&drawn),
            },
            drawn,
            colour,
            point: None,
            mark: None,
            used_ms: None,
        }
    }

    #[must_use]
    pub(crate) fn reader(&self) -> CursorReports {
        self.reader.clone()
    }

    pub(crate) const fn point(&self) -> Option<Point> {
        self.point
    }

    pub(crate) fn offer(&mut self, badge: Action, aim: Option<Point>) {
        let placement = match aim {
            Some(point) => {
                self.point = Some(point);
                CursorPlacement::Aim(point)
            }
            None => CursorPlacement::BadgeOnly(self.point),
        };
        self.reader.latest.store(Some(Arc::new(CursorReport {
            colour: self.colour,
            badge,
            placement,
        })));
    }
}

impl Drop for Publisher {
    fn drop(&mut self) {
        self.reader.latest.store(None);
    }
}
