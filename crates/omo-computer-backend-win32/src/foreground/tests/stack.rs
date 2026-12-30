//! The scripted windows' order, topmost first.

use crate::foreground::desk::Window;

pub struct Stack(pub Vec<Window>);

impl Stack {
    pub fn raise(&mut self, window: Window) {
        self.0.retain(|other| *other != window);
        self.0.insert(0, window);
    }

    pub fn put_behind(&mut self, window: Window, above: Window) {
        self.0.retain(|other| *other != window);
        let at = self.0.iter().position(|other| *other == above);
        self.0
            .insert(at.expect("a window in the order") + 1, window);
    }
}
