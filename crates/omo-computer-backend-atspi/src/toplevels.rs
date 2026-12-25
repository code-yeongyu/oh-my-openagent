//! The desktop's windows as the applications themselves announce them, for a desktop that lists
//! none: a Wayland client is told nothing about other clients' windows.

use crate::bus::{Bus, BusError, BusResult, ObjectId};
use crate::owner::FRAME_ROLES;

/// One top-level window. Where it is on the screen is not known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Toplevel {
    pub object: ObjectId,
    pub pid: u32,
    /// The name the application gives itself.
    pub app: String,
    pub title: String,
    pub active: bool,
    pub minimized: bool,
}

pub struct Toplevels<B>(B);

impl<B: Bus> Toplevels<B> {
    #[must_use]
    pub const fn new(bus: B) -> Self {
        Self(bus)
    }

    /// Every window, and whether an application that did not answer was left out.
    ///
    /// # Errors
    /// The accessibility bus cannot be read.
    pub fn list(&mut self) -> BusResult<(Vec<Toplevel>, bool)> {
        let (mut windows, mut cut) = (Vec::new(), false);
        for (pid, application) in self.0.applications()? {
            match self.of(pid, &application) {
                Ok(own) => windows.extend(own),
                Err(BusError::NoBus) => return Err(BusError::NoBus),
                Err(BusError::Timeout | BusError::Failed(_)) => cut = true,
            }
        }
        Ok((windows, cut))
    }

    fn of(&mut self, pid: u32, application: &ObjectId) -> BusResult<Vec<Toplevel>> {
        let app = self.0.read(application)?.name.unwrap_or_default();
        let mut windows = Vec::new();
        for object in self.0.children(application)? {
            let facts = self.0.read(&object)?;
            if FRAME_ROLES.contains(&facts.role.as_str()) {
                windows.push(Toplevel {
                    object,
                    pid,
                    app: app.clone(),
                    title: facts.name.unwrap_or_default(),
                    active: facts.states.active,
                    minimized: facts.states.iconified,
                });
            }
        }
        Ok(windows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake::{facts, id, Fake, PID};

    #[test]
    fn the_window_list_names_the_active_window_and_says_when_an_application_hung() {
        let fake = Fake::notes(1.0, 1);
        let mut mail = facts("frame", "Mail");
        mail.states.active = true;
        fake.put("/other", facts("application", "mail"), &["/mail", "/tray"]);
        fake.put("/mail", mail, &[]);
        fake.put("/tray", facts("panel", "tray"), &[]);
        let mut list = Toplevels::new(fake.clone());
        let (windows, cut) = list.list().expect("list");
        let seen: Vec<_> = windows
            .iter()
            .map(|w| (w.pid, w.app.as_str(), w.title.as_str(), w.active))
            .collect();
        assert_eq!(
            seen,
            [(PID, "editor", "Notes", false), (1, "mail", "Mail", true)]
        );
        assert!(!cut);
        fake.scene().hung = vec![id("/mail")];
        let (windows, cut) = list.list().expect("list");
        assert_eq!((windows.len(), cut), (1, true), "the hung one is left out");
    }
}
