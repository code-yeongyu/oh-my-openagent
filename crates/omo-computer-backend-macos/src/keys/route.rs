//! Keys for one window, as strokes. A stroke opens with the first press, holds the keyboard while
//! any key is down, and hands it back after the last release, so a chord is primed once and never
//! split between two windows.

use omo_computer_core::backend::{BackendResult, Delivered, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::intervention::{scalars, TextDelivery};
use omo_computer_core::report::FocusRestoration;

use super::hand_back::hand_back;
use super::keymap::{self, Key};
use super::priming::{prime, prove, refuse_active_user, Borrowed};
use super::seam::{KeyDesk, KeyEvent, KeyTarget};

/// The system built no event, so nothing went out.
const NOT_POSTED: Refusal = Refusal::bare(EngineCode::BackgroundUnavailable);

struct Stroke {
    target: KeyTarget,
    tag: u64,
    borrowed: Option<Borrowed>,
    held: Vec<Key>,
}

impl Stroke {
    /// The event that moves `key`, with the modifiers held once it has moved.
    fn event(&self, key: Key, down: bool) -> KeyEvent {
        let held = self.held.iter().fold(0, |flags, key| flags | key.flag);
        KeyEvent::moved(key, down, held, self.tag)
    }
}

/// The background key route of one session. A caller that stops between two events of a chord
/// must call [`KeyRoute::finish`]; dropping the route does it too.
pub struct KeyRoute<D: KeyDesk> {
    pub(super) desk: D,
    stroke: Option<Stroke>,
    restoration: FocusRestoration,
}

impl<D: KeyDesk> KeyRoute<D> {
    pub const fn new(desk: D) -> Self {
        Self {
            desk,
            stroke: None,
            restoration: FocusRestoration::Untouched,
        }
    }

    #[cfg(test)]
    pub(crate) const fn desk(&self) -> &D {
        &self.desk
    }

    /// Where the last stroke left the focus.
    pub const fn restoration(&self) -> FocusRestoration {
        self.restoration
    }

    /// Presses or releases the key `name` in `target`. A release whose window lost the keyboard
    /// is withheld (`count` 0): it would reach another window.
    ///
    /// # Errors
    /// `InvalidKey{unknown_key}`, or the reason a press could not be proven to reach `target`,
    /// with that press not sent and the stroke ended.
    pub fn key(
        &mut self,
        target: KeyTarget,
        name: &str,
        down: bool,
        tag: u64,
    ) -> BackendResult<Delivered> {
        let key = keymap::key(name).ok_or(keymap::UNKNOWN_KEY)?;
        let sent = if down {
            self.press(target, key, tag)?;
            true
        } else {
            self.release(target, key)
        };
        Ok(Delivered {
            count: u32::from(sent),
            of: 1,
        })
    }

    /// Types `text` one character at a time, each on its own proof. `interrupt` is asked before
    /// every character after the first.
    pub fn text(
        &mut self,
        target: KeyTarget,
        text: &str,
        tag: u64,
        interrupt: &mut dyn FnMut() -> bool,
    ) -> TextDelivery {
        let mut delivery = TextDelivery {
            sent: 0,
            of: scalars(text),
            refusal: None,
            interrupted: false,
        };
        for character in text.chars() {
            if delivery.sent > 0 && interrupt() {
                delivery.interrupted = true;
                break;
            }
            if let Err(refusal) = self.character(target, character, tag) {
                delivery.refusal = Some(refusal);
                break;
            }
            delivery.sent += 1;
        }
        self.finish_unless_held();
        delivery
    }

    /// Types one character on its own proof. The keyboard stays borrowed for the next one until
    /// [`Self::finish_unless_held`].
    ///
    /// # Errors
    /// The reason the character could not be proven to reach `target`, with it not sent.
    pub fn character(&mut self, target: KeyTarget, character: char, tag: u64) -> BackendResult<()> {
        self.ready(target, tag)?;
        self.post(target, &KeyEvent::typed(character, tag))
    }

    /// Ends the open stroke: releases what is held and hands the keyboard back.
    pub fn finish(&mut self) -> FocusRestoration {
        if let Some(mut stroke) = self.stroke.take() {
            while let Some(key) = stroke.held.pop() {
                self.post_release(&stroke, key);
            }
            if let Some(borrowed) = stroke.borrowed {
                self.restoration = hand_back(&mut self.desk, stroke.target, &borrowed);
            }
        }
        self.restoration
    }

    fn press(&mut self, target: KeyTarget, key: Key, tag: u64) -> BackendResult<()> {
        self.ready(target, tag)?;
        let Some(event) = self.stroke.as_ref().map(|stroke| stroke.event(key, true)) else {
            return Err(NOT_POSTED);
        };
        self.post(target, &[event])?;
        if let Some(stroke) = self.stroke.as_mut().filter(|s| !s.held.contains(&key)) {
            stroke.held.push(key);
        }
        Ok(())
    }

    /// Opens a stroke on `target`, or proves again that the open one still holds the keyboard. A
    /// refusal ends the stroke, and it is never primed a second time: focus that moved during a
    /// stroke moved for a reason.
    fn ready(&mut self, target: KeyTarget, tag: u64) -> BackendResult<()> {
        if self.stroke.as_ref().is_some_and(|s| s.target != target) {
            self.finish();
        }
        let ready = if let Some(stroke) = &self.stroke {
            let taken = stroke.borrowed.is_some();
            let user = if taken {
                refuse_active_user(&mut self.desk, target)
            } else {
                Ok(())
            };
            user.and_then(|()| prove(&mut self.desk, target))
        } else {
            let (primed, borrowed) = prime(&mut self.desk, target);
            self.restoration = FocusRestoration::Untouched;
            self.stroke = Some(Stroke {
                target,
                tag,
                borrowed,
                held: Vec::new(),
            });
            primed
        };
        if ready.is_err() {
            self.finish();
        }
        ready
    }

    fn post(&mut self, target: KeyTarget, events: &[KeyEvent]) -> BackendResult<()> {
        if self.desk.post(target.pid, events) {
            Ok(())
        } else {
            self.finish();
            Err(NOT_POSTED)
        }
    }

    fn release(&mut self, target: KeyTarget, key: Key) -> bool {
        let Some(mut stroke) = self.stroke.take_if(|stroke| stroke.target == target) else {
            return false;
        };
        let held = stroke.held.iter().position(|held| *held == key);
        let sent = held.is_some_and(|index| {
            stroke.held.remove(index);
            self.post_release(&stroke, key)
        });
        self.stroke = Some(stroke);
        self.finish_unless_held();
        sent
    }

    fn post_release(&mut self, stroke: &Stroke, key: Key) -> bool {
        prove(&mut self.desk, stroke.target).is_ok()
            && self
                .desk
                .post(stroke.target.pid, &[stroke.event(key, false)])
    }

    /// Hands the keyboard back when no key is held any more.
    pub fn finish_unless_held(&mut self) {
        if self.stroke.as_ref().is_some_and(|s| s.held.is_empty()) {
            self.finish();
        }
    }
}

impl<D: KeyDesk> Drop for KeyRoute<D> {
    fn drop(&mut self) {
        self.finish();
    }
}
