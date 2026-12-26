//! The rule by which a live row gets its window in front or uncovered, without a desktop.

#[path = "front/rule.rs"]
mod rule;

use rule::{establish, Desk, View};

const START: &str = "StartMenuExperienceHost";
const SEARCH: &str = "SearchHost";

/// A desktop on which `above` lies over the window, topmost first.
#[derive(Default)]
struct Scripted {
    above: Vec<&'static str>,
    /// Opens over the window at this frame.
    late: Option<(u32, &'static str)>,
    unpainted_frames: u32,
    raised: u32,
    cleared: u32,
    frames: u32,
}

impl Desk for Scripted {
    fn view(&self) -> View {
        match self.above.first() {
            Some(name) if self.raised > 0 => View::Behind((*name).to_owned()),
            Some(_) => View::Unpainted,
            None if self.frames < self.unpainted_frames => View::Unpainted,
            None => View::Ready,
        }
    }

    fn raise(&mut self) {
        self.raised += 1;
    }

    fn clear(&mut self) {
        self.cleared += 1;
        self.above.retain(|name| ![START, SEARCH].contains(name));
    }

    fn is_overdue(&self) -> bool {
        self.frames >= 5
    }

    fn composed(&mut self) {
        self.frames += 1;
        if let Some((_, name)) = self.late.take_if(|(frame, _)| *frame == self.frames) {
            self.above.push(name);
        }
    }
}

#[test]
fn a_window_with_nothing_in_the_way_is_raised_once_and_nothing_is_cleared() {
    let mut desk = Scripted::default();
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!((desk.raised, desk.cleared), (1, 0));
}

#[test]
fn a_shell_window_in_the_way_is_cleared_and_the_window_is_raised_again() {
    let mut desk = Scripted {
        above: vec![START, SEARCH],
        ..Scripted::default()
    };
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!((desk.raised, desk.cleared), (2, 1));
}

#[test]
fn a_shell_window_that_opens_while_the_row_waits_is_cleared_too() {
    let mut desk = Scripted {
        late: Some((2, START)),
        unpainted_frames: 3,
        ..Scripted::default()
    };
    assert_eq!(establish(&mut desk), Ok(()));
    assert_eq!((desk.raised, desk.cleared), (2, 1));
}

#[test]
fn a_window_that_may_not_be_closed_is_an_error_that_names_it() {
    let mut desk = Scripted {
        above: vec![START, "wsl"],
        ..Scripted::default()
    };
    assert_eq!(establish(&mut desk), Err("behind wsl".to_owned()));
}

#[test]
fn a_window_whose_pixels_are_not_there_yet_is_waited_for_and_not_assumed() {
    let mut slow = Scripted {
        unpainted_frames: 3,
        ..Scripted::default()
    };
    assert_eq!(establish(&mut slow), Ok(()));
    assert_eq!(slow.frames, 3);
    let mut never = Scripted {
        unpainted_frames: u32::MAX,
        ..Scripted::default()
    };
    let refused = establish(&mut never);
    assert_eq!(refused, Err("not on the screen".to_owned()));
}
