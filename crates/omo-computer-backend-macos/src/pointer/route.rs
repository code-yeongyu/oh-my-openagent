//! The route's state: where a gesture is aimed and which press still owes its release.
//! Modelled in `specs/tla/computer-macos-background-pointer.tla.ts`.

use std::sync::mpsc;

use omo_computer_core::backend::{
    BackendResult, Delivered, InputEvent, Refusal, TaggedInput, WindowRouteFacts,
};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::Placement;
use omo_computer_core::params::{Button, Point};
use omo_computer_safety::Holds;

use super::event::{Kind, StampedEvent};
use super::recipe::{before_press, follow, Gesture, Step};
use super::seam::{PointerOs, Target, IDENTITY_CHANGED};
use super::{occlusion, title_bar};
use crate::capture::types::CgWindow;
use crate::displays::contains;

const NOT_FOUND: Refusal = Refusal::bare(EngineCode::WindowNotFound);
const OUTSIDE: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
const TITLE_BAR: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::ProviderSelfActivates,
);
const COVERED: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::MultiWindow);
/// The row's next call is a foreground click, so the caller can pick another route.
const OTHER_SPACE: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
/// No measured wheel recipe: `probes/macos-spi.tsv:wheel-textedit` and its siblings.
const WHEEL: Refusal = Refusal::new(EngineCode::BackgroundUnavailable, Reason::PointerHw);
const NOT_POINTER: Refusal = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
/// A press without an aim, a second press, or a release of nothing.
const NO_REGION: Refusal = Refusal::new(EngineCode::InputFailed, Reason::NoRegion);
/// The user or the host ended the call before its press.
const OVER: Refusal = Refusal::new(
    EngineCode::BackgroundUnavailable,
    Reason::UserActiveInTarget,
);

const ONE: Delivered = Delivered { count: 1, of: 1 };

/// Where one input goes, as the backend knows it when it sends.
#[derive(Debug, Clone, Copy)]
pub struct Address<'a> {
    /// The listed window id.
    pub window: &'a str,
    /// The window's Space against the current one.
    pub placement: Placement,
    /// `CGEventFlags` of the modifiers this call holds.
    pub modifiers: u64,
}

/// The gesture under way and the clicks it has pressed.
#[derive(Debug, Clone, Copy)]
struct Aim {
    gesture: Gesture,
    clicks: i64,
}

/// A button that is down in the target app: the last event sent for it.
#[derive(Debug, Clone)]
struct Held {
    button: Button,
    target: Target,
    last: StampedEvent,
}

/// The background pointer of one session. Dropping it releases a held button.
pub struct BackgroundPointer<O: PointerOs> {
    os: O,
    aim: Option<Aim>,
    held: Option<Held>,
}

impl<O: PointerOs> BackgroundPointer<O> {
    pub const fn new(os: O) -> Self {
        Self {
            os,
            aim: None,
            held: None,
        }
    }

    /// Sends one pointer input to `to`.
    ///
    /// # Errors
    /// Every refusal is made before this input is posted; at most the two primer taps of a first
    /// press went out, which name no location and hit nothing. A refusal while a button is down
    /// leaves it owed: send the release, or call [`Holds::release`].
    pub fn post(&mut self, to: &Address<'_>, input: &TaggedInput) -> BackendResult<Delivered> {
        match input.event {
            InputEvent::PointerMove(point) => match self.held.take() {
                Some(held) => self.drag(to, held, point),
                None => self.hover(to, point, input.tag),
            },
            InputEvent::Button { button, down: true } => self.press(to, button, input.tag),
            InputEvent::Button {
                button,
                down: false,
            } => self.lift(to, button),
            InputEvent::Scroll { .. } => Err(WHEEL),
            InputEvent::Key { .. } | InputEvent::Text(_) => Err(NOT_POINTER),
        }
    }

    /// What the route ladder asks before it picks this route.
    #[must_use]
    pub fn route_facts(&self, to: &Address<'_>, points: &[Point]) -> WindowRouteFacts {
        if gate(to.placement).is_err() {
            // The ladder has no fact for a closed gate: these are the ones it refuses a click and
            // a drag on.
            return WindowRouteFacts {
                raises_window: true,
                cross_window: true,
                ..WindowRouteFacts::default()
            };
        }
        let raises_window = self.os.windows().is_ok_and(|windows| {
            find(&windows, to.window)
                .is_ok_and(|window| points.iter().any(|point| self.in_title_bar(window, *point)))
        });
        WindowRouteFacts {
            raises_window,
            ..WindowRouteFacts::default()
        }
    }

    fn hover(&mut self, to: &Address<'_>, at: Point, tag: u64) -> BackendResult<Delivered> {
        self.aim = None;
        let target = self.admit(to, at)?;
        let gesture = Gesture {
            target,
            at,
            group: self.os.gesture(),
        };
        self.os.post(&[gesture.hover(tag)])?;
        self.aim = Some(Aim { gesture, clicks: 0 });
        Ok(ONE)
    }

    fn press(&mut self, to: &Address<'_>, button: Button, tag: u64) -> BackendResult<Delivered> {
        let aim = self.aim.filter(|_| self.held.is_none()).ok_or(NO_REGION)?;
        let aimed = aim.gesture.target;
        if !names(to.window, aimed.number) {
            return Err(NO_REGION);
        }
        self.admit(to, aim.gesture.at)?.unchanged_from(&aimed)?;
        let clicks = aim.clicks + 1;
        if clicks == 1 {
            self.os.post(&aim.gesture.primer(tag))?;
        }
        self.os.wait(before_press(clicks));
        // The window can move, close or be covered during the pause.
        self.admit(to, aim.gesture.at)?.unchanged_from(&aimed)?;
        // Last before the post: the pause and the reads above leave time for a stop.
        if self.os.is_interrupted() {
            return Err(OVER);
        }
        let press = aim.gesture.press(button, clicks, tag, to.modifiers);
        self.os.post(std::slice::from_ref(&press))?;
        self.aim = Some(Aim { clicks, ..aim });
        self.held = Some(Held {
            button,
            target: aimed,
            last: press.event,
        });
        Ok(ONE)
    }

    fn drag(&mut self, to: &Address<'_>, mut held: Held, at: Point) -> BackendResult<Delivered> {
        let mut step = follow(&held.last, Kind::Dragged(held.button));
        step.event.at = at;
        step.event.local = Point {
            x: at.x - held.target.bounds.x,
            y: at.y - held.target.bounds.y,
        };
        let sent = if !names(to.window, held.last.window) {
            Err(NO_REGION)
        } else if !contains(&held.target.bounds, at.x, at.y) {
            Err(OUTSIDE)
        } else {
            gate(to.placement)
                .and_then(|()| self.live(to)?.1.unchanged_from(&held.target))
                .and_then(|()| self.os.post(std::slice::from_ref(&step)))
        };
        if sent.is_ok() {
            held.last = step.event;
            // The next press needs a new hover: this gesture ended somewhere else.
            self.aim = None;
        }
        self.held = Some(held);
        sent.map(|()| ONE)
    }

    /// The release of a held button is never re-admitted: the app already has the press.
    fn lift(&mut self, to: &Address<'_>, button: Button) -> BackendResult<Delivered> {
        let owed = self
            .held
            .as_ref()
            .is_some_and(|held| held.button == button && names(to.window, held.last.window));
        if !owed {
            return Err(NO_REGION);
        }
        self.release_held()?.then_some(ONE).ok_or(IDENTITY_CHANGED)
    }

    /// Whether a release went out. None is owed to another process that has the id by now.
    fn release_held(&mut self) -> BackendResult<bool> {
        let Some(held) = &self.held else {
            return Ok(false);
        };
        let start = self.os.process_start(held.target.pid);
        if start.is_some_and(|start| start != held.target.process_start) {
            self.held = None;
            return Ok(false);
        }
        let up: Step = follow(&held.last, Kind::Up(held.button));
        self.os.post(&[up])?;
        self.held = None;
        Ok(true)
    }

    /// Every window, and the target behind `to` as it is now.
    fn live(&self, to: &Address<'_>) -> BackendResult<(Vec<CgWindow>, Target)> {
        let windows = self.os.windows()?;
        let window = find(&windows, to.window)?;
        let target = Target {
            number: window.number,
            pid: window.pid,
            process_start: self.os.process_start(window.pid).ok_or(NOT_FOUND)?,
            bounds: window.bounds,
        };
        Ok((windows, target))
    }

    /// The live target behind `to`, when a click at `at` may reach it in the background.
    fn admit(&self, to: &Address<'_>, at: Point) -> BackendResult<Target> {
        gate(to.placement)?;
        let (windows, target) = self.live(to)?;
        let window = find(&windows, to.window)?;
        if !contains(&window.bounds, at.x, at.y) {
            return Err(OUTSIDE);
        }
        if self.in_title_bar(window, at) {
            return Err(TITLE_BAR);
        }
        let app_window = self.os.app_window_at(window.pid, at);
        if occlusion::covered(to.placement, app_window, &windows, &target, at) {
            return Err(COVERED);
        }
        Ok(target)
    }

    fn in_title_bar(&self, window: &CgWindow, at: Point) -> bool {
        let height = title_bar::height(&window.bounds, self.os.close_button(window));
        contains(&window.bounds, at.x, at.y) && at.y < window.bounds.y + height
    }

    #[cfg(test)]
    pub(crate) const fn os(&self) -> &O {
        &self.os
    }

    #[cfg(test)]
    pub(super) const fn os_mut(&mut self) -> &mut O {
        &mut self.os
    }
}

impl<O: PointerOs> Drop for BackgroundPointer<O> {
    fn drop(&mut self) {
        // Nobody is left to hear of a release that failed.
        let _ = self.release_held();
    }
}

impl<O: PointerOs> Holds for BackgroundPointer<O> {
    fn release(&mut self, done: mpsc::Sender<()>) {
        self.aim = None;
        if self.release_held().is_ok() {
            // A receiver that stopped listening has already given up on this stop.
            let _ = done.send(());
        }
    }
}

/// The one gate on where the route delivers: a window proven on the current Space. An unknown
/// placement is refused too, because nobody may be able to see that window. It opens to other
/// Spaces only once `probes/macos-spi.tsv:post-to-pid-off-space` reads CONFIRMS on macOS 15 and
/// 26; the occlusion rule behind it already covers them.
const fn gate(placement: Placement) -> BackendResult<()> {
    match placement {
        Placement::Current => Ok(()),
        Placement::Other | Placement::Unknown => Err(OTHER_SPACE),
    }
}

fn names(id: &str, number: u32) -> bool {
    id.parse() == Ok(number)
}

fn find<'a>(windows: &'a [CgWindow], id: &str) -> BackendResult<&'a CgWindow> {
    windows
        .iter()
        .find(|w| names(id, w.number))
        .ok_or(NOT_FOUND)
}
