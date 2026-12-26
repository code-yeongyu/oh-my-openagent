use std::sync::{Arc, Mutex};

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use super::arrow::{runs, size, Run};
use super::{CursorMark, Mark, MarkServer};
use crate::capture::server::XError;

const MARK: Mark = Mark {
    x: 40,
    y: 30,
    scale: 1.0,
    colour: 0x15_5d_fc,
};

/// What the screen shows: the mark, and whether each request is refused.
#[derive(Default)]
struct Screen {
    mark: Option<Mark>,
    refuse_show: bool,
    refuse_hide: bool,
}

#[derive(Clone, Default)]
struct FakeScreen(Arc<Mutex<Screen>>);

impl FakeScreen {
    fn with<T>(&self, use_it: impl FnOnce(&mut Screen) -> T) -> T {
        use_it(&mut self.0.lock().expect("screen"))
    }

    fn shown(&self) -> Option<Mark> {
        self.with(|screen| screen.mark)
    }
}

impl MarkServer for FakeScreen {
    fn show(&mut self, mark: &Mark) -> Result<(), XError> {
        self.with(|screen| {
            if screen.refuse_show {
                return Err(XError("BadAlloc".into()));
            }
            screen.mark = Some(*mark);
            Ok(())
        })
    }

    fn hide(&mut self) -> Result<(), XError> {
        self.with(|screen| {
            if screen.refuse_hide {
                return Err(XError("gone".into()));
            }
            screen.mark = None;
            Ok(())
        })
    }
}

#[test]
fn a_screen_read_never_sees_the_mark_and_it_comes_back_where_it_was() {
    let screen = FakeScreen::default();
    let mut mark = CursorMark::new(Box::new(screen.clone()));
    mark.draw(MARK).expect("drawn");
    assert_eq!(mark.without(|| Ok(screen.shown())), Ok(None));
    assert_eq!(screen.shown(), Some(MARK));
    let failed = Refusal::bare(EngineCode::CaptureFailed);
    assert_eq!(mark.without(|| Err::<(), _>(failed.clone())), Err(failed));
    assert_eq!(
        screen.shown(),
        Some(MARK),
        "a failed read brings it back too"
    );
}

#[test]
fn a_read_does_not_bring_back_a_mark_that_was_cleared() {
    let screen = FakeScreen::default();
    let mut mark = CursorMark::new(Box::new(screen.clone()));
    mark.draw(MARK).expect("drawn");
    mark.clear().expect("cleared");
    mark.without(|| Ok(())).expect("read");
    assert_eq!(screen.shown(), None);
}

#[test]
fn a_mark_that_cannot_be_taken_down_refuses_the_frame() {
    let screen = FakeScreen::default();
    let mut mark = CursorMark::new(Box::new(screen.clone()));
    mark.draw(MARK).expect("drawn");
    screen.with(|screen| screen.refuse_hide = true);
    assert_eq!(
        mark.without(|| Ok(())),
        Err(Refusal::bare(EngineCode::CaptureFailed))
    );
}

#[test]
fn a_mark_that_could_not_be_cleared_is_still_kept_out_of_frames() {
    let screen = FakeScreen::default();
    let mut mark = CursorMark::new(Box::new(screen.clone()));
    mark.draw(MARK).expect("drawn");
    screen.with(|screen| screen.refuse_hide = true);
    mark.clear().expect_err("still up");
    screen.with(|screen| screen.refuse_hide = false);
    assert_eq!(mark.without(|| Ok(screen.shown())), Ok(None));
    mark.clear().expect("cleared");
    assert_eq!(screen.shown(), None);
}

#[test]
fn a_mark_that_cannot_be_drawn_is_refused_and_counts_as_down() {
    let screen = FakeScreen::default();
    let mut mark = CursorMark::new(Box::new(screen.clone()));
    screen.with(|screen| screen.refuse_show = true);
    let refused = Refusal::new(EngineCode::ControlRequired, Reason::NoPresenceSurface);
    assert_eq!(mark.draw(MARK), Err(refused));
    screen.with(|screen| screen.refuse_show = false);
    mark.without(|| Ok(())).expect("read");
    assert_eq!(screen.shown(), None);
}

#[test]
fn the_arrow_starts_at_its_tip_and_grows_with_the_scale() {
    assert_eq!(size(1.0), (14, 21));
    assert_eq!(size(2.0), (28, 41));
    let small = runs(1.0);
    assert_eq!(
        small[0],
        Run {
            x: 0,
            y: 0,
            width: 1
        }
    );
    let area = |runs: &[Run]| runs.iter().map(|run| u32::from(run.width)).sum::<u32>();
    let ratio = f64::from(area(&runs(2.0))) / f64::from(area(&small));
    assert!((3.5..4.5).contains(&ratio), "{ratio}");
}
