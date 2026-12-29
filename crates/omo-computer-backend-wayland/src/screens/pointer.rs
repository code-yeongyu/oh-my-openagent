//! A virtual pointer on the same connection that reports the display layout.
use crate::backend::NO_INPUT;
use omo_computer_core::backend::{BackendResult, Delivered, InputEvent, Refusal};
use omo_computer_core::error::EngineCode;
use omo_computer_core::params::Button;
use omo_computer_core::results::DisplayInfo;
use std::time::Instant;
use wayland_client::{
    protocol::wl_pointer::{Axis, ButtonState},
    Connection, Proxy,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1;

pub struct Pointer {
    device: ZwlrVirtualPointerV1,
    connection: Connection,
    held: Vec<u32>,
    started: Instant,
}

impl Pointer {
    pub fn new(device: ZwlrVirtualPointerV1, connection: Connection) -> Self {
        Self {
            device,
            connection,
            held: Vec::new(),
            started: Instant::now(),
        }
    }
    fn time(&self) -> u32 {
        self.started.elapsed().as_millis() as u32
    }
    pub fn post(
        &mut self,
        event: &InputEvent,
        displays: &[DisplayInfo],
    ) -> BackendResult<Delivered> {
        if !self.device.is_alive() || displays.is_empty() {
            return Err(NO_INPUT);
        }
        let time = self.time();
        match *event {
            InputEvent::PointerMove(point) => {
                let axis = |value: f64, bounds: fn(&DisplayInfo) -> (f64, f64)| {
                    let mut start = f64::INFINITY;
                    let mut end = f64::NEG_INFINITY;
                    for display in displays {
                        let (at, size) = bounds(display);
                        start = start.min(at);
                        end = end.max(at + size);
                    }
                    let extent = (end - start).round().max(1.) as u32;
                    (
                        (value - start).round().clamp(0., f64::from(extent - 1)) as u32,
                        extent,
                    )
                };
                let (x, w) = axis(point.x, |d| (d.bounds.x, d.bounds.width));
                let (y, h) = axis(point.y, |d| (d.bounds.y, d.bounds.height));
                self.device.motion_absolute(time, x, y, w, h);
            }
            InputEvent::Button { button, down } => {
                let code = match button {
                    Button::Left => 0x110,
                    Button::Right => 0x111,
                    Button::Middle => 0x112,
                };
                self.held.retain(|&held| held != code);
                let state = if down {
                    self.held.push(code);
                    ButtonState::Pressed
                } else {
                    ButtonState::Released
                };
                self.device.button(time, code, state);
            }
            InputEvent::Scroll { dx, dy } => {
                self.device.axis(time, Axis::VerticalScroll, dy);
                if dx != 0. {
                    self.device.axis(time, Axis::HorizontalScroll, dx);
                }
            }
            InputEvent::Key { .. } | InputEvent::Text(_) => return Err(NO_INPUT),
        }
        self.device.frame();
        self.connection
            .flush()
            .map_err(|_| Refusal::bare(EngineCode::InputFailed))?;
        Ok(Delivered { count: 1, of: 1 })
    }
}
impl Drop for Pointer {
    fn drop(&mut self) {
        for &code in &self.held {
            self.device.button(self.time(), code, ButtonState::Released);
            self.device.frame();
        }
        self.device.destroy();
        let _ = self.connection.flush();
    }
}
