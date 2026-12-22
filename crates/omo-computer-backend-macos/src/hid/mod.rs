//! The input of a foreground lease: the pointer and the keys as a device sends them, for whatever is
//! in front. Every event carries the engine's tag, by which the lease's guard tells it from the
//! user's. What was pressed is remembered until it is released: a lease leaves nothing down.

#[cfg(target_os = "macos")]
pub mod os;
#[cfg(test)]
pub(crate) mod tests;

use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal, TaggedInput};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::{Button, Point};

use crate::keys::keymap::{self, Key};
use crate::keys::seam::KeyEvent;
use crate::pointer::event::Kind;

const NOT_POSTED: Refusal = Refusal::bare(EngineCode::InputFailed);
/// A second press, a release of nothing, or a press nobody can place.
const NO_REGION: Refusal = Refusal::new(EngineCode::InputFailed, Reason::NoRegion);

/// One event for the global stream.
#[derive(Debug, Clone, PartialEq)]
pub enum HidEvent {
    Pointer {
        kind: Kind,
        at: Point,
        clicks: i64,
        flags: u64,
        tag: u64,
    },
    /// Pixels, positive down and to the right.
    Wheel {
        down: i32,
        right: i32,
        flags: u64,
        tag: u64,
    },
    Key(KeyEvent),
}

pub trait HidOs: Send {
    fn pointer(&mut self) -> Option<Point>;
    /// Posts `events` in order, all or none; `false` when one could not be built.
    fn post(&mut self, events: &[HidEvent]) -> bool;
}

/// The foreground input of one session.
pub struct ForegroundInput<O> {
    os: O,
    at: Option<Point>,
    clicks: i64,
    /// What is down, in the order it was pressed, with the tag it was pressed under.
    buttons: Vec<(Button, u64)>,
    keys: Vec<(Key, u64)>,
}

impl<O: HidOs> ForegroundInput<O> {
    #[cfg(test)]
    pub(crate) const fn os_mut(&mut self) -> &mut O {
        &mut self.os
    }

    pub const fn new(os: O) -> Self {
        Self {
            os,
            at: None,
            clicks: 0,
            buttons: Vec::new(),
            keys: Vec::new(),
        }
    }

    /// # Errors
    /// `InvalidKey` for a key this keyboard has not, `InputFailed` when the event did not go out.
    pub fn post(&mut self, input: &TaggedInput) -> BackendResult<Delivered> {
        let tag = input.tag;
        let sent = match &input.event {
            InputEvent::PointerMove(at) => self.glide(*at, tag).map(|()| true),
            InputEvent::Button { button, down: true } => self.press(*button, tag).map(|()| true),
            InputEvent::Button {
                button,
                down: false,
            } => self.lift(*button).map(|()| true),
            InputEvent::Scroll { dx, dy } => self
                .send(&[HidEvent::Wheel {
                    down: pixels(*dy),
                    right: pixels(*dx),
                    flags: self.flags(),
                    tag,
                }])
                .map(|()| true),
            InputEvent::Key { key, down } => {
                let key = keymap::key(key).ok_or(keymap::UNKNOWN_KEY)?;
                if *down {
                    self.push(key, tag).map(|()| true)
                } else {
                    self.pull(key)
                }
            }
            InputEvent::Text(text) => text
                .chars()
                .try_for_each(|character| self.character(character, tag))
                .map(|()| true),
        }?;
        Ok(Delivered {
            count: u32::from(sent),
            of: 1,
        })
    }

    /// Types one character.
    ///
    /// # Errors
    /// `InputFailed`.
    pub fn character(&mut self, character: char, tag: u64) -> BackendResult<()> {
        // Together: a press whose release cannot be built must not go out.
        self.send(&KeyEvent::typed(character, tag).map(HidEvent::Key))
    }

    /// Releases everything that is down, the last press first. `false` when something could not be
    /// released: it stays owed, and the rest is released all the same.
    pub fn release(&mut self) -> bool {
        // A failed `lift` or `pull` keeps what it could not release.
        for (button, _) in self.buttons.clone().into_iter().rev() {
            let _ = self.lift(button);
        }
        for (key, _) in self.keys.clone().into_iter().rev() {
            let _ = self.pull(key);
        }
        let is_released = self.buttons.is_empty() && self.keys.is_empty();
        if is_released {
            self.at = None;
            self.clicks = 0;
        }
        is_released
    }

    /// The modifiers that are held.
    fn flags(&self) -> u64 {
        self.keys.iter().fold(0, |flags, (key, _)| flags | key.flag)
    }

    fn send(&mut self, events: &[HidEvent]) -> BackendResult<()> {
        self.os.post(events).then_some(()).ok_or(NOT_POSTED)
    }

    fn button(&mut self, kind: Kind, at: Point, tag: u64) -> BackendResult<()> {
        let (clicks, flags) = (self.clicks, self.flags());
        self.send(&[HidEvent::Pointer {
            kind,
            at,
            clicks,
            flags,
            tag,
        }])
    }

    fn glide(&mut self, at: Point, tag: u64) -> BackendResult<()> {
        let held = self.buttons.last().map(|(button, _)| *button);
        // A press after a move is a new click, not the second half of a double click.
        if held.is_none() {
            self.clicks = 0;
        }
        self.button(held.map_or(Kind::Move, Kind::Dragged), at, tag)?;
        self.at = Some(at);
        Ok(())
    }

    fn press(&mut self, button: Button, tag: u64) -> BackendResult<()> {
        if self.buttons.iter().any(|(held, _)| *held == button) {
            return Err(NO_REGION);
        }
        let at = self.at.or_else(|| self.os.pointer()).ok_or(NO_REGION)?;
        self.clicks += 1;
        self.button(Kind::Down(button), at, tag)?;
        self.at = Some(at);
        self.buttons.push((button, tag));
        Ok(())
    }

    fn lift(&mut self, button: Button) -> BackendResult<()> {
        let held = self.buttons.iter().position(|(held, _)| *held == button);
        let index = held.ok_or(NO_REGION)?;
        let at = self.at.or_else(|| self.os.pointer()).ok_or(NO_REGION)?;
        self.button(Kind::Up(button), at, self.buttons[index].1)?;
        self.buttons.remove(index);
        Ok(())
    }

    fn push(&mut self, key: Key, tag: u64) -> BackendResult<()> {
        let event = KeyEvent::moved(key, true, self.flags(), tag);
        self.send(&[HidEvent::Key(event)])?;
        if !self.keys.iter().any(|(held, _)| *held == key) {
            self.keys.push((key, tag));
        }
        Ok(())
    }

    /// `Ok(false)` for a key that is not down: nothing is owed for it.
    fn pull(&mut self, key: Key) -> BackendResult<bool> {
        let Some(index) = self.keys.iter().position(|(held, _)| *held == key) else {
            return Ok(false);
        };
        let (_, tag) = self.keys.remove(index);
        let event = KeyEvent::moved(key, false, self.flags(), tag);
        if let Err(refusal) = self.send(&[HidEvent::Key(event)]) {
            self.keys.insert(index, (key, tag));
            return Err(refusal);
        }
        Ok(true)
    }
}

/// Whole pixels away from zero, so that a small scroll is still one. A float cast saturates.
#[allow(clippy::cast_possible_truncation)]
fn pixels(delta: f64) -> i32 {
    let whole = delta.abs().ceil() as i32;
    if delta < 0.0 {
        -whole
    } else {
        whole
    }
}
