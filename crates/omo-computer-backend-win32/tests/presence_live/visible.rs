//! Gets a probe's form on the screen before anything is measured on it.

/// What the desktop shows where the form is.
pub enum View<W> {
    Visible,
    Covered {
        by: W,
        name: String,
    },
    /// Nothing covers the form, but its pixels are not in the frame.
    Unpainted,
}

pub trait Desk {
    type Window;

    fn view(&self) -> View<Self::Window>;
    /// Puts the form on top of the topmost windows.
    fn raise(&mut self);
    fn put_away(&mut self, window: Self::Window);
    fn is_overdue(&self) -> bool;
    /// Waits for the next composed frame.
    fn composed(&mut self);
}

/// Raises the form and puts away what still covers it, until the form is seen.
///
/// # Errors
/// What was there instead when the time was up.
pub fn establish<D: Desk>(desk: &mut D) -> Result<(), String> {
    desk.raise();
    loop {
        let seen = desk.view();
        if desk.is_overdue() {
            return match seen {
                View::Visible => Ok(()),
                View::Covered { name, .. } => Err(format!("covered by {name}")),
                View::Unpainted => Err("not on the screen".to_owned()),
            };
        }
        match seen {
            View::Visible => return Ok(()),
            View::Covered { by, name } => {
                println!("LEG presence put away {name}");
                desk.put_away(by);
                desk.raise();
            }
            View::Unpainted => {}
        }
        desk.composed();
    }
}
