//! Keys for one window, as strokes. A stroke opens with the first press, holds the keyboard while
//! any key is down, and hands it back after the last release, so a chord is primed once and never
//! split between two windows. Only a stop releases wherever the focus is.

use omo_computer_core::backend::{BackendResult, Delivered, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::intervention::{scalars, TextDelivery};
use omo_computer_core::report::FocusRestoration;

use super::hand_back::hand_back;
use super::keymap::{self, Key};
use super::priming::{exists, prime, prove, refuse_active_user, Borrowed, GONE, UNPROVEN};
use super::seam::{KeyDesk, KeyEvent, KeyTarget};

/// The system built no event, so nothing went out.
const NOT_POSTED: Refusal = Refusal::bare(EngineCode::BackgroundUnavailable);

/// What became of the release of a key that is no longer down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Release {
    Sent,
    /// The window is gone, and with it whatever it held.
    Gone,
}

struct Stroke {
    target: KeyTarget,
    tag: u64,
    borrowed: Option<Borrowed>,
}

/// A key that is down in `target`.
struct Down {
    target: KeyTarget,
    tag: u64,
    key: Key,
    /// Its release did not go out, or its stroke is over. One that is not owed is held by the open
    /// stroke.
    owed: bool,
}

/// The background key route of one session. A caller that stops between two events of a chord
/// must call [`KeyRoute::finish`]; dropping the route is a stop, [`KeyRoute::release_all`].
pub struct KeyRoute<D: KeyDesk> {
    pub(super) desk: D,
    stroke: Option<Stroke>,
    /// In the order of the presses, since the last press is released first.
    down: Vec<Down>,
    restoration: FocusRestoration,
}

impl<D: KeyDesk> KeyRoute<D> {
    pub const fn new(desk: D) -> Self {
        Self {
            desk,
            stroke: None,
            down: Vec::new(),
            restoration: FocusRestoration::Untouched,
        }
    }

    #[cfg(test)]
    pub(crate) const fn desk(&self) -> &D {
        &self.desk
    }

    #[cfg(test)]
    pub(crate) const fn desk_mut(&mut self) -> &mut D {
        &mut self.desk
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

    /// Ends the open stroke: releases what is held and hands the keyboard back. A release that would
    /// reach another window is withheld and stays owed.
    pub fn finish(&mut self) -> FocusRestoration {
        if let Some(stroke) = self.stroke.take() {
            while let Some(at) = self.down.iter().rposition(|down| !down.owed) {
                // One that does not go out is owed from here on.
                let _ = self.let_go(at, prove);
            }
            if let Some(borrowed) = &stroke.borrowed {
                self.restoration = hand_back(&mut self.desk, stroke.target, borrowed);
            }
            self.desk.stroke_ended();
        }
        self.restoration
    }

    /// Releases every key that is down, for a stop, and ends the open stroke. The releases are
    /// posted even when another window of the application has the keyboard now: so does a real
    /// keyboard, whose release goes wherever the focus is, and a key that stays down is worse. A
    /// window that is gone is owed nothing. `false` when a post failed; that key stays owed.
    pub fn release_all(&mut self) -> bool {
        for at in (0..self.down.len()).rev() {
            // One that does not go out stays in the list, which is what is answered.
            let _ = self.let_go(at, exists);
        }
        self.finish();
        self.down.is_empty()
    }

    /// Releases the key at `at` once `check` allows it. One that stays down is owed from then on.
    fn let_go(
        &mut self,
        at: usize,
        check: fn(&mut D, KeyTarget) -> BackendResult<()>,
    ) -> BackendResult<Release> {
        let down = self.down.remove(at);
        let released = match check(&mut self.desk, down.target) {
            Err(GONE) => Ok(Release::Gone),
            Err(refusal) => Err(refusal),
            Ok(()) => {
                let held = self.modifiers(down.target);
                let up = KeyEvent::moved(down.key, false, held, down.tag);
                if self.desk.post(down.target.pid, &[up]) {
                    Ok(Release::Sent)
                } else {
                    Err(NOT_POSTED)
                }
            }
        };
        if released.is_err() {
            self.down.insert(at, Down { owed: true, ..down });
        }
        released
    }

    /// The flags of the modifiers that are down in `target`.
    fn modifiers(&self, target: KeyTarget) -> u64 {
        let there = self.down.iter().filter(|down| down.target == target);
        there.fold(0, |flags, down| flags | down.key.flag)
    }

    fn press(&mut self, target: KeyTarget, key: Key, tag: u64) -> BackendResult<()> {
        self.ready(target, tag)?;
        // Every key of a stroke carries the tag it was opened with.
        let tag = self.stroke.as_ref().map_or(tag, |stroke| stroke.tag);
        let held = self.modifiers(target);
        self.post(target, &[KeyEvent::moved(key, true, held, tag)])?;
        if self.held(target, key).is_none() {
            self.down.push(Down {
                target,
                tag,
                key,
                owed: false,
            });
        }
        Ok(())
    }

    /// Where `key` is in the list when the open stroke holds it in `target`.
    fn held(&self, target: KeyTarget, key: Key) -> Option<usize> {
        let mut down = self.down.iter();
        down.position(|down| !down.owed && down.target == target && down.key == key)
    }

    /// Opens a stroke on `target`, or proves again that the open one still holds the keyboard, and
    /// pays the releases `target` is owed. A refusal ends the stroke, and it is never primed a
    /// second time: focus that moved during a stroke moved for a reason.
    fn ready(&mut self, target: KeyTarget, tag: u64) -> BackendResult<()> {
        if self.stroke.as_ref().is_some_and(|s| s.target != target) {
            self.finish();
        }
        let proven = if self.stroke.is_some() {
            self.still_key(target)
        } else {
            let (primed, borrowed) = prime(&mut self.desk, target);
            self.restoration = FocusRestoration::Untouched;
            self.stroke = Some(Stroke {
                target,
                tag,
                borrowed,
            });
            primed
        };
        // Last before the post: whatever was waited for above, the lease may have ended meanwhile.
        let ready = proven.and_then(|()| self.pay(target)).and_then(|()| {
            if self.desk.is_interrupted() {
                Err(UNPROVEN)
            } else {
                Ok(())
            }
        });
        if ready.is_err() {
            self.finish();
        }
        ready
    }

    /// The open stroke still has the keyboard for `target`, and the user does not want it.
    fn still_key(&mut self, target: KeyTarget) -> BackendResult<()> {
        if self.stroke.as_ref().is_some_and(|s| s.borrowed.is_some()) {
            refuse_active_user(&mut self.desk, target)?;
        }
        prove(&mut self.desk, target)
    }

    /// Posts the releases `target` is owed, now that it has the keyboard again: a new key must not
    /// meet one that is still down.
    fn pay(&mut self, target: KeyTarget) -> BackendResult<()> {
        let mut paid = false;
        let owed = |down: &Down| down.owed && down.target == target;
        while let Some(at) = self.down.iter().rposition(owed) {
            self.let_go(at, prove)?;
            paid = true;
        }
        if paid {
            // The application may have answered a release by moving its focus.
            self.still_key(target)
        } else {
            Ok(())
        }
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
        if self.stroke.as_ref().is_none_or(|s| s.target != target) {
            return false;
        }
        let sent = self
            .held(target, key)
            .is_some_and(|at| self.let_go(at, prove) == Ok(Release::Sent));
        self.finish_unless_held();
        sent
    }

    /// Hands the keyboard back when no key is held any more.
    pub fn finish_unless_held(&mut self) {
        if self.down.iter().all(|down| down.owed) {
            self.finish();
        }
    }
}

impl<D: KeyDesk> Drop for KeyRoute<D> {
    fn drop(&mut self) {
        self.release_all();
    }
}
