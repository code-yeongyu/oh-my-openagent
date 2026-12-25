//! Gets a probe's window where the probe needs it before anything is measured.

/// Where the window is.
pub enum View {
    /// Where the probe needs it.
    Ready,
    /// This one is in the way.
    Behind(String),
    /// Nothing is in the way, but the window does not show yet.
    Unpainted,
}

pub trait Desk {
    fn view(&self) -> View;
    /// Asks Windows to put the window where the probe needs it.
    fn raise(&mut self);
    /// Closes the first sign-in, search and start windows in the way, and nothing else.
    fn clear(&mut self);
    fn is_overdue(&self) -> bool;
    /// Waits for the next composed frame.
    fn composed(&mut self);
}

/// Raises the window and clears the way until the window is ready.
///
/// # Errors
/// What was there instead when the time was up.
pub fn establish<D: Desk>(desk: &mut D) -> Result<(), String> {
    desk.raise();
    loop {
        let seen = desk.view();
        let is_overdue = desk.is_overdue();
        match seen {
            View::Ready => return Ok(()),
            View::Behind(name) if is_overdue => return Err(format!("behind {name}")),
            View::Unpainted if is_overdue => return Err("not on the screen".to_owned()),
            View::Behind(_) => {
                desk.clear();
                desk.raise();
            }
            View::Unpainted => {}
        }
        desk.composed();
    }
}
