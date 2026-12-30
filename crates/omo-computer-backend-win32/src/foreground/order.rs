//! Where the windows a lease visited stood among the others. An activation raises a window to the
//! top, and giving the front back leaves it right behind.

use super::desk::{Desk, Window};

/// How long Windows may take to move a window in the order.
const ORDER_MS: u64 = 100;

#[derive(Debug, Default)]
pub(super) struct Order {
    /// The windows before the first visit, topmost first.
    before: Vec<Window>,
    raised: Vec<Window>,
}

impl Order {
    /// Notes that `window` is about to be raised; whether this lease had not raised it yet. With a
    /// window in front that no visit raised, a new lease begins.
    pub(super) fn raises(&mut self, desk: &mut impl Desk, window: Window) -> bool {
        let front = desk.front();
        if !front.is_some_and(|front| self.raised.contains(&front)) {
            self.before = desk.windows();
            self.raised.clear();
        }
        let is_new = !self.raised.contains(&window);
        if is_new {
            self.raised.push(window);
        }
        is_new
    }

    /// Puts every raised window back, the lowest first, so that each finds the ones that were below
    /// it in their places.
    pub(super) fn put_all_back(&self, desk: &mut impl Desk) {
        for window in self.before.iter().rev() {
            if self.raised.contains(window) {
                self.lower(desk, *window);
            }
        }
    }

    /// Puts back the one window a refused entry raised.
    pub(super) fn put_back(&mut self, desk: &mut impl Desk, window: Window) {
        self.raised.retain(|raised| *raised != window);
        self.lower(desk, window);
    }

    /// Puts `window` back under the windows it was raised over. The one in front stays.
    fn lower(&self, desk: &mut impl Desk, window: Window) {
        if desk.front() == Some(window) {
            return;
        }
        if let Some(above) = self.passed(desk, window) {
            desk.put_behind(window, above);
            desk.wait_until(ORDER_MS, |desk| self.passed(desk, window).is_none());
        }
    }

    /// The lowest window that was above `window` and is right below it now, with others like it in
    /// between. The first one that was below it before ends the search: what the user moved further
    /// down stays there.
    fn passed(&self, desk: &mut impl Desk, window: Window) -> Option<Window> {
        let rank = |window| self.before.iter().position(|before| *before == window);
        let was = rank(window)?;
        desk.windows()
            .into_iter()
            .skip_while(|other| *other != window)
            .skip(1)
            .filter_map(|other| rank(other).map(|rank| (other, rank)))
            .take_while(|(_, rank)| *rank < was)
            .last()
            .map(|(other, _)| other)
    }
}
