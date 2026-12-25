//! The displays as the compositor describes them.

use omo_computer_core::listing::Rect;
use omo_computer_core::results::DisplayInfo;
use wayland_client::protocol::wl_output::{self, Transform, WlOutput};
use wayland_client::WEnum;
use wayland_protocols::xdg::xdg_output::zv1::client::zxdg_output_v1::{self, ZxdgOutputV1};

pub struct Output {
    pub global: u32,
    pub handle: WlOutput,
    pub logical: Option<ZxdgOutputV1>,
    name: Option<String>,
    /// In device pixels, before any rotation.
    mode: (i32, i32),
    position: (i32, i32),
    turned: bool,
    scale: i32,
    logical_position: Option<(i32, i32)>,
    logical_size: Option<(i32, i32)>,
}

impl Output {
    pub const fn new(global: u32, handle: WlOutput) -> Self {
        Self {
            global,
            handle,
            logical: None,
            name: None,
            mode: (0, 0),
            position: (0, 0),
            turned: false,
            scale: 1,
            logical_position: None,
            logical_size: None,
        }
    }

    /// `true` when the description is complete again.
    pub fn read(&mut self, event: wl_output::Event) -> bool {
        match event {
            wl_output::Event::Geometry {
                x, y, transform, ..
            } => {
                self.position = (x, y);
                self.turned = matches!(
                    transform,
                    WEnum::Value(
                        Transform::_90
                            | Transform::_270
                            | Transform::Flipped90
                            | Transform::Flipped270
                    )
                );
            }
            wl_output::Event::Mode {
                flags: WEnum::Value(flags),
                width,
                height,
                ..
            } if flags.contains(wl_output::Mode::Current) => self.mode = (width, height),
            wl_output::Event::Scale { factor } => self.scale = factor.max(1),
            wl_output::Event::Name { name } => self.name = Some(name),
            wl_output::Event::Done => return true,
            _ => {}
        }
        false
    }

    pub fn read_logical(&mut self, event: &zxdg_output_v1::Event) {
        match *event {
            zxdg_output_v1::Event::LogicalPosition { x, y } => self.logical_position = Some((x, y)),
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                self.logical_size = Some((width, height));
            }
            _ => {}
        }
    }

    /// The display in logical points; `None` while the compositor has not said enough.
    pub fn info(&self) -> Option<DisplayInfo> {
        let pixels = if self.turned {
            (self.mode.1, self.mode.0)
        } else {
            self.mode
        };
        let (x, y) = self.logical_position.unwrap_or(self.position);
        let (width, height) = self
            .logical_size
            .unwrap_or((pixels.0 / self.scale, pixels.1 / self.scale));
        if width <= 0 || height <= 0 {
            return None;
        }
        let bounds = Rect {
            x: x.into(),
            y: y.into(),
            width: width.into(),
            height: height.into(),
        };
        let name = self.name.clone();
        Some(DisplayInfo {
            id: name.unwrap_or_else(|| format!("output-{}", self.global)),
            // Fractional scales show only in the ratio.
            scale: f64::from(pixels.0) / bounds.width,
            bounds,
            // Wayland has no primary display; the one at the origin is where desktops put it.
            primary: (x, y) == (0, 0),
            truncated: None,
        })
    }
}
