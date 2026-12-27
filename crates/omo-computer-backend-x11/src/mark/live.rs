//! The live arrow window, on a connection of its own.

use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::shape::SK;
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::{
    ConfigureWindowAux, ConnectionExt as _, CreateWindowAux, Rectangle, StackMode, WindowClass,
};
use x11rb::protocol::Event;

use super::arrow::{runs, size};
use super::{Mark, MarkServer};
use crate::capture::server::{XError, XServer};
use crate::capture::X11Connection;

/// Two frames with no drawing: the windows under the arrow, and a compositor, are done.
const QUIET: Duration = Duration::from_millis(33);
/// A screen that never stops drawing (a video) is read anyway.
const LIMIT: Duration = Duration::from_millis(200);
const POLL: Duration = Duration::from_millis(2);

struct Window {
    id: u32,
    scale: f64,
    colour: u32,
}

pub struct XMark {
    x: X11Connection,
    window: Option<Window>,
}

impl XMark {
    /// # Errors
    /// The display cannot be reached, or lacks XFixes (the arrow's shape and its input
    /// transparency) or Damage (knowing when the screen under it is repainted).
    pub fn connect(display: &str) -> Result<Self, XError> {
        let x = X11Connection::connect(display)?;
        if !x.has_shapes_and_damage() {
            return Err(XError("no XFixes or Damage extension".into()));
        }
        Ok(Self { x, window: None })
    }

    fn create(&self, mark: &Mark) -> Result<u32, XError> {
        let conn = &self.x.conn;
        let (width, height) = size(mark.scale);
        let look = CreateWindowAux::new()
            .override_redirect(1)
            .background_pixel(mark.colour);
        let (id, root) = (conn.generate_id()?, self.x.screen().root);
        conn.create_window(
            0,
            id,
            root,
            mark.x,
            mark.y,
            width,
            height,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &look,
        )?
        .check()?;
        let rows: Vec<Rectangle> = runs(mark.scale)
            .iter()
            .map(|run| Rectangle {
                x: run.x,
                y: run.y,
                width: run.width,
                height: 1,
            })
            .collect();
        for (kind, rectangles) in [(SK::BOUNDING, rows.as_slice()), (SK::INPUT, &[])] {
            let region = conn.generate_id()?;
            conn.xfixes_create_region(region, rectangles)?.check()?;
            conn.xfixes_set_window_shape_region(id, kind, 0, 0, region)?
                .check()?;
            conn.xfixes_destroy_region(region)?;
        }
        Ok(id)
    }

    fn wait_until_quiet(&self) -> Result<(), XError> {
        let start = Instant::now();
        let mut drawn = start;
        while drawn.elapsed() < QUIET && start.elapsed() < LIMIT {
            while let Some(event) = self.x.conn.poll_for_event()? {
                if matches!(event, Event::DamageNotify(_)) {
                    drawn = Instant::now();
                }
            }
            std::thread::sleep(POLL);
        }
        Ok(())
    }
}

impl MarkServer for XMark {
    fn show(&mut self, mark: &Mark) -> Result<(), XError> {
        let same = |window: &Window| {
            window.scale.to_bits() == mark.scale.to_bits() && window.colour == mark.colour
        };
        let id = match self.window.take_if(|window| !same(window)) {
            Some(old) => {
                self.x.conn.destroy_window(old.id)?;
                None
            }
            None => self.window.as_ref().map(|window| window.id),
        };
        let id = match id {
            Some(id) => id,
            None => {
                let id = self.create(mark)?;
                self.window = Some(Window {
                    id,
                    scale: mark.scale,
                    colour: mark.colour,
                });
                id
            }
        };
        let place = ConfigureWindowAux::new()
            .x(i32::from(mark.x))
            .y(i32::from(mark.y))
            .stack_mode(StackMode::ABOVE);
        self.x.conn.configure_window(id, &place)?;
        self.x.conn.map_window(id)?.check()?;
        Ok(())
    }

    fn hide(&mut self) -> Result<(), XError> {
        let Some(window) = &self.window else {
            return Ok(());
        };
        let conn = &self.x.conn;
        let drawing = conn.generate_id()?;
        conn.damage_create(
            drawing,
            self.x.screen().root,
            damage::ReportLevel::RAW_RECTANGLES,
        )?
        .check()?;
        conn.unmap_window(window.id)?.check()?;
        self.wait_until_quiet()?;
        conn.damage_destroy(drawing)?.check()?;
        Ok(())
    }
}
