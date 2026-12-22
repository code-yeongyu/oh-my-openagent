//! One window's own pixels from its Composite pixmap, read only after the client repainted.

use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::composite::ConnectionExt as _;
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat};
use x11rb::protocol::Event;

use super::connection::{coordinate, extent, is_x11_error, X11Connection};
use super::damage_wait::{DamageWait, DamageWatch};
use super::server::{PixmapRead, WindowPlacement, XError};

const DAMAGE_WAIT: Duration = Duration::from_millis(100);
const DAMAGE_POLL: Duration = Duration::from_millis(2);

impl X11Connection {
    /// Whether the client repainted before the deadline: only a notify after the `ClearArea`'s
    /// sequence is the client's repaint; the `DamageCreate` report and the server paint come before.
    fn wait_damage(&self, damage_id: u32, watch: DamageWatch) -> Result<bool, XError> {
        let deadline = Instant::now() + DAMAGE_WAIT;
        while Instant::now() < deadline {
            while let Some(event) = self.conn.poll_for_event()? {
                let repaint = matches!(event, Event::DamageNotify(notify)
                    if notify.damage == damage_id && watch.after_notify(notify.sequence) == DamageWait::Repainted);
                if repaint {
                    return Ok(true);
                }
            }
            std::thread::sleep(DAMAGE_POLL);
        }
        Ok(false)
    }

    pub(super) fn read_pixmap(
        &self,
        window: u32,
        placement: &WindowPlacement,
    ) -> Result<PixmapRead, XError> {
        let damage_id = if self.damage {
            let id = self.conn.generate_id()?;
            self.conn
                .damage_create(id, window, damage::ReportLevel::RAW_RECTANGLES)?
                .check()?;
            Some(id)
        } else {
            None
        };
        let clear = self
            .conn
            .clear_area(true, window, 0, 0, 0, 0)?
            .sequence_number();
        // The round trip right behind the ClearArea: every event generated after it carries a
        // later sequence number than the ClearArea's own.
        self.conn.get_input_focus()?.reply()?;
        let watch =
            DamageWatch::new(u16::try_from(clear & u64::from(u16::MAX)).unwrap_or_default());
        let repainted = match damage_id {
            Some(id) => self.wait_damage(id, watch)?,
            None => false,
        };
        if !repainted {
            if let Some(id) = damage_id {
                self.conn.damage_destroy(id)?;
            }
            return Ok(PixmapRead::NotRepainted);
        }
        let pixmap = self.conn.generate_id()?;
        let named = self
            .conn
            .composite_name_window_pixmap(window, pixmap)?
            .check();
        let pixmap_named = named.is_ok();
        let read = match named {
            Err(error) if is_x11_error(&error) => Ok(PixmapRead::Unmapped),
            Err(error) => Err(error.into()),
            Ok(()) => self.pixmap_image(pixmap, placement),
        };
        if pixmap_named {
            self.conn.free_pixmap(pixmap)?;
        }
        if let Some(id) = damage_id {
            self.conn.damage_destroy(id)?;
        }
        read
    }

    fn pixmap_image(&self, pixmap: u32, placement: &WindowPlacement) -> Result<PixmapRead, XError> {
        let border = coordinate(i32::try_from(placement.border).unwrap_or(i32::MAX))?;
        let (width, height) = (
            extent(placement.rect.width)?,
            extent(placement.rect.height)?,
        );
        let reply = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                pixmap,
                border,
                border,
                width,
                height,
                u32::MAX,
            )?
            .reply();
        match reply {
            Ok(image) => Ok(PixmapRead::Image(self.zimage(
                image.depth,
                placement.visual,
                placement.rect.width,
                placement.rect.height,
                image.data,
            )?)),
            Err(error) if is_x11_error(&error) => Ok(PixmapRead::Unmapped),
            Err(error) => Err(error.into()),
        }
    }
}
