//! The packets each input event becomes, and the one place they are sent from.

use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal, TaggedInput};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::params::{self, Point};

use super::desk::{Desk, Pixel, Screen};
use super::keys::virtual_key;
use super::lease::Lease;
use super::text::pieces;

/// One physical mouse button, whatever the user swapped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
    Middle,
}

/// One injected input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Packet {
    /// A mouse input that does nothing but make this process the last to have sent one.
    Blank,
    /// A position in 65536ths of the virtual screen.
    Move {
        x: i32,
        y: i32,
    },
    Button {
        button: Button,
        down: bool,
    },
    /// Positive scrolls up.
    Wheel {
        delta: i32,
    },
    /// Positive scrolls right.
    HorizontalWheel {
        delta: i32,
    },
    Key {
        key: u16,
        down: bool,
    },
    /// One UTF-16 unit, whatever the keyboard layout.
    Unit {
        unit: u16,
        down: bool,
    },
}

const FAILED: Refusal = Refusal::bare(EngineCode::InputFailed);
const OUTSIDE: Refusal = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
const ENTER: u16 = 0x0D;
const NOTCH: i32 = 120;
const PIXELS_PER_NOTCH: f64 = 40.0;
/// How long a move may take to show in the pointer's position.
const POINTER_MS: u64 = 100;
/// How long Windows may refuse a release before it is left for later.
const RELEASE_MS: u64 = 100;

impl Lease {
    /// Sends one event to whatever is in front, every packet of it carrying the input's tag.
    ///
    /// # Errors
    /// `InvalidCoordinateFrame{outside_frame}` or `InvalidKey{unknown_key}` with nothing sent;
    /// `InputFailed` when Windows took only part of it or the pointer is not where it was sent.
    pub fn post(&mut self, desk: &mut impl Desk, input: &TaggedInput) -> BackendResult<Delivered> {
        self.tag = Some(input.tag);
        match &input.event {
            InputEvent::PointerMove(to) => self.move_to(desk, *to, input.tag)?,
            InputEvent::Button { button, down } => {
                let button = physical(*button, desk.swapped());
                self.press(
                    desk,
                    |down| Packet::Button { button, down },
                    *down,
                    input.tag,
                )?;
            }
            InputEvent::Key { key, down } => {
                let key = virtual_key(key)?;
                self.press(desk, |down| Packet::Key { key, down }, *down, input.tag)?;
            }
            InputEvent::Scroll { dx, dy } => {
                let turns = [
                    Packet::Wheel { delta: -turn(*dy) },
                    Packet::HorizontalWheel { delta: turn(*dx) },
                ];
                for turn in turns {
                    if !matches!(
                        turn,
                        Packet::Wheel { delta: 0 } | Packet::HorizontalWheel { delta: 0 }
                    ) {
                        self.send(desk, &[turn], input.tag)?;
                    }
                }
            }
            InputEvent::Text(text) => {
                for piece in pieces(text) {
                    self.send(desk, &strokes(piece), input.tag)?;
                }
            }
        }
        Ok(Delivered { count: 1, of: 1 })
    }

    pub(super) fn move_to(
        &mut self,
        desk: &mut impl Desk,
        to: Point,
        tag: u64,
    ) -> BackendResult<()> {
        let pixel = pixel_of(to)
            .filter(|pixel| desk.shows(*pixel))
            .ok_or(OUTSIDE)?;
        let packet = aim(desk.screen(), pixel);
        self.send(desk, &[packet], tag)?;
        // A clipped pointer stays behind without an error, and the next press would land there.
        if !desk.wait_until(POINTER_MS, |desk| desk.pointer() == Some(pixel)) {
            return Err(FAILED);
        }
        self.aimed = Some((to, pixel));
        Ok(())
    }

    fn press(
        &mut self,
        desk: &mut impl Desk,
        packet: impl Fn(bool) -> Packet,
        down: bool,
        tag: u64,
    ) -> BackendResult<()> {
        self.send(desk, &[packet(down)], tag)?;
        let release = packet(false);
        self.held.retain(|held| *held != release);
        if down {
            self.held.push(release);
        }
        Ok(())
    }

    /// Releases what a stopped send left down, last pressed first; whether all of it is up. What
    /// Windows takes no release for, as while the secure desktop is up, stays held.
    pub(super) fn release(&mut self, desk: &mut impl Desk) -> bool {
        self.release_from(desk, 0)
    }

    fn release_from(&mut self, desk: &mut impl Desk, first: usize) -> bool {
        let Some(tag) = self.tag else {
            return true;
        };
        desk.wait_until(RELEASE_MS, |desk| {
            for at in (first..self.held.len()).rev() {
                if desk.send(&[self.held[at]], tag) == 1 {
                    self.held.remove(at);
                }
            }
            self.held.len() <= first
        })
    }

    /// Every batch of several packets is made of press and release pairs, so when Windows stops
    /// after an odd number of them the next packet is the release that is owed.
    fn send(&mut self, desk: &mut impl Desk, batch: &[Packet], tag: u64) -> BackendResult<()> {
        let taken = desk.send(batch, tag);
        if taken >= batch.len() {
            return Ok(());
        }
        if taken % 2 == 1 {
            let owed = batch[taken];
            self.held.retain(|held| *held != owed);
            self.held.push(owed);
            self.release_from(desk, self.held.len() - 1);
        }
        Err(FAILED)
    }
}

/// The pixel a point lies in.
fn pixel_of(point: Point) -> Option<Pixel> {
    let whole = |at: f64| {
        let at = at.floor();
        // A whole number inside the range of `i32`: the cast is exact.
        (f64::from(i32::MIN)..=f64::from(i32::MAX))
            .contains(&at)
            .then_some(at as i32)
    };
    Some(Pixel {
        x: whole(point.x)?,
        y: whole(point.y)?,
    })
}

/// Windows multiplies back and drops the fraction, so the position is rounded up: rounded to the
/// nearest, half of the pixels would come out one short.
fn aim(screen: Screen, to: Pixel) -> Packet {
    let part = |at: i32, start: i32, size: i32| {
        let size = i64::from(size.max(1));
        let scaled = (i64::from(at) - i64::from(start)) * 65_536;
        i32::try_from((scaled + size - 1) / size).unwrap_or(i32::MAX)
    };
    Packet::Move {
        x: part(to.x, screen.left, screen.width),
        y: part(to.y, screen.top, screen.height),
    }
}

/// Windows swaps the buttons of injected input too.
const fn physical(button: params::Button, swapped: bool) -> Button {
    match (button, swapped) {
        (params::Button::Left, false) | (params::Button::Right, true) => Button::Left,
        (params::Button::Right, false) | (params::Button::Left, true) => Button::Right,
        (params::Button::Middle, _) => Button::Middle,
    }
}

/// The wheel turn of a scroll in pixels: whole notches, at least one for any motion.
fn turn(pixels: f64) -> i32 {
    let notches = (pixels.abs() / PIXELS_PER_NOTCH).round().max(1.0);
    if pixels == 0.0 || pixels.is_nan() {
        return 0;
    }
    // Saturates, and a turn that large is already past every document.
    let turn = (notches as i32).saturating_mul(NOTCH);
    if pixels < 0.0 {
        -turn
    } else {
        turn
    }
}

fn strokes(piece: &str) -> Vec<Packet> {
    if matches!(piece, "\r" | "\n" | "\r\n") {
        return [true, false]
            .map(|down| Packet::Key { key: ENTER, down })
            .to_vec();
    }
    piece
        .encode_utf16()
        .flat_map(|unit| [true, false].map(|down| Packet::Unit { unit, down }))
        .collect()
}
