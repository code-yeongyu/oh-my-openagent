//! The stop listener: the chord on a physical keyboard, whichever window has the focus or a
//! grab. A chord it cannot arm, or cannot type any more, leaves it deaf, and a deaf listener
//! refuses every call.

use omo_computer_core::backend::{BackendResult, Refusal, StopListener};
use omo_computer_core::error::{EngineCode, Reason};

use super::chord::{Down, StopCodes, StopKeys};
use super::{Devices, Lost, RawEvent, RawServer};

/// It exists and cannot hear.
pub const DEAF: Refusal = Refusal::new(EngineCode::StopPathUnavailable, Reason::Deaf);
/// Its connection broke; the supervisor arms another.
const GONE: Refusal = Refusal::bare(EngineCode::StopPathUnavailable);

pub struct X11StopListener {
    server: Box<dyn RawServer>,
    chord: StopKeys,
    codes: Option<StopCodes>,
    down: Down,
    devices: Devices,
}

impl X11StopListener {
    /// # Errors
    /// Deaf when the keymap cannot type `chord`; gone when the connection broke.
    pub fn arm(mut server: Box<dyn RawServer>, chord: StopKeys) -> BackendResult<Self> {
        let codes = chord
            .on(&server.keymap().map_err(|Lost| GONE)?)
            .ok_or(DEAF)?;
        let down = Down::holding(server.held().map_err(|Lost| GONE)?);
        Ok(Self {
            server,
            chord,
            codes: Some(codes),
            down,
            devices: Devices::default(),
        })
    }
}

impl StopListener for X11StopListener {
    fn poll_stop(&mut self) -> BackendResult<bool> {
        let gone = |Lost| GONE;
        self.server.now().map_err(gone)?;
        let mut stopped = false;
        while let Some(event) = self.server.next().map_err(gone)? {
            match event {
                RawEvent::Key {
                    device, code, down, ..
                } => {
                    if !self.devices.physical(self.server.as_mut(), device) {
                        continue;
                    }
                    if !down {
                        self.down.release(code);
                    } else if let Some(codes) = &self.codes {
                        stopped |= self.down.press(code, codes);
                    }
                }
                RawEvent::DevicesChanged => self.devices.changed(),
                RawEvent::KeymapChanged => {
                    self.codes = self.chord.on(&self.server.keymap().map_err(gone)?);
                }
                RawEvent::Button { .. } | RawEvent::FrontChanged => {}
            }
        }
        // A stop heard before the keymap lost the chord still counts.
        if stopped || self.codes.is_some() {
            Ok(stopped)
        } else {
            Err(DEAF)
        }
    }
}
