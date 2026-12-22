//! The rule by which the presence leg gets its form on the screen, without a desktop.

#[path = "presence_live/visible.rs"]
mod visible;

use visible::{establish, Desk, View};

/// A desktop on which `above` lies over the form, topmost first.
#[derive(Default)]
struct Scripted {
    above: Vec<&'static str>,
    /// Windows that come back above whatever is raised.
    stubborn: bool,
    unpainted_frames: u32,
    raised: u32,
    hidden: Vec<String>,
    frames: u32,
}

impl Desk for Scripted {
    type Window = String;

    fn view(&self) -> View<String> {
        match self.above.first() {
            Some(name) if self.raised > 0 => View::Covered {
                by: (*name).to_owned(),
                name: (*name).to_owned(),
            },
            Some(_) => View::Unpainted,
            None if self.frames < self.unpainted_frames => View::Unpainted,
            None => View::Visible,
        }
    }

    fn raise(&mut self) {
        self.raised += 1;
    }

    fn put_away(&mut self, window: String) {
        if !self.stubborn {
            self.above.retain(|name| *name != window);
        }
        self.hidden.push(window);
    }

    fn is_overdue(&self) -> bool {
        self.frames >= 5
    }

    fn composed(&mut self) {
        self.frames += 1;
    }
}

#[test]
fn a_form_nothing_covers_is_raised_and_nothing_is_hidden() {
    let mut desk = Scripted::default();
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!((desk.raised, desk.hidden.len()), (1, 0));
}

#[test]
fn every_window_left_above_the_raised_form_is_put_away() {
    let mut desk = Scripted {
        above: vec!["wsl", "explorer"],
        ..Scripted::default()
    };
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!(desk.hidden, ["wsl", "explorer"]);
}

#[test]
fn a_form_that_stays_covered_is_an_error_that_names_the_window() {
    let mut desk = Scripted {
        above: vec!["wsl"],
        stubborn: true,
        ..Scripted::default()
    };
    assert_eq!(establish(&mut desk), Err("covered by wsl".to_owned()));
}

#[test]
fn a_form_whose_pixels_are_not_there_yet_is_waited_for_and_not_assumed() {
    let slow = Scripted {
        unpainted_frames: 3,
        ..Scripted::default()
    };
    let mut desk = slow;
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!(desk.frames, 3);
    let mut never = Scripted {
        unpainted_frames: u32::MAX,
        ..Scripted::default()
    };
    let refused = establish(&mut never);
    assert_eq!(refused, Err("not on the screen".to_owned()));
}
