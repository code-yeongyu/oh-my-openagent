//! The live [`XServer`] over a [`X11Connection`].

use x11rb::connection::Connection;
use x11rb::protocol::composite::{self, ConnectionExt as _};
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, ImageFormat, MapState};

use super::connection::{coordinate, extent, is_x11_error, X11Connection};
use super::server::{
    ClientWindow, CursorImage, Monitor, PixelRect, PixmapRead, Screen, WindowPlacement, XError,
    XServer, ZImage,
};

impl XServer for X11Connection {
    fn screen(&self) -> Screen {
        let screen = &self.conn.setup().roots[self.screen_index];
        Screen {
            root: screen.root,
            width: u32::from(screen.width_in_pixels),
            height: u32::from(screen.height_in_pixels),
            width_mm: u32::from(screen.width_in_millimeters),
            height_mm: u32::from(screen.height_in_millimeters),
        }
    }

    fn composite_available(&self) -> bool {
        self.composite
    }

    fn has_xwayland_extension(&self) -> bool {
        self.xwayland
    }

    fn output_names(&self) -> Result<Vec<String>, XError> {
        if !self.randr {
            return Ok(Vec::new());
        }
        let resources = self
            .conn
            .randr_get_screen_resources_current(self.root())?
            .reply()?;
        let name = |output| {
            let info = self
                .conn
                .randr_get_output_info(output, resources.config_timestamp)?
                .reply()?;
            Ok(String::from_utf8_lossy(&info.name).into_owned())
        };
        resources.outputs.iter().copied().map(name).collect()
    }

    fn monitors(&self) -> Result<Vec<Monitor>, XError> {
        if !self.randr {
            return Ok(Vec::new());
        }
        let reply = self.conn.randr_get_monitors(self.root(), true)?.reply()?;
        reply
            .monitors
            .into_iter()
            .map(|monitor| {
                let name = self.conn.get_atom_name(monitor.name)?.reply()?.name;
                Ok(Monitor {
                    atom: monitor.name,
                    name: String::from_utf8_lossy(&name).into_owned(),
                    primary: monitor.primary,
                    rect: PixelRect {
                        x: i32::from(monitor.x),
                        y: i32::from(monitor.y),
                        width: u32::from(monitor.width),
                        height: u32::from(monitor.height),
                    },
                    width_mm: monitor.width_in_millimeters,
                    height_mm: monitor.height_in_millimeters,
                })
            })
            .collect()
    }

    fn resource_manager(&self) -> Result<Option<String>, XError> {
        let reply = self
            .conn
            .get_property(
                false,
                self.root(),
                AtomEnum::RESOURCE_MANAGER,
                AtomEnum::STRING,
                0,
                1 << 20,
            )?
            .reply()?;
        Ok((!reply.value.is_empty()).then(|| String::from_utf8_lossy(&reply.value).into_owned()))
    }

    fn root_image(&self, rect: PixelRect) -> Result<ZImage, XError> {
        let (x, y) = (coordinate(rect.x)?, coordinate(rect.y)?);
        let (width, height) = (extent(rect.width)?, extent(rect.height)?);
        let reply = self
            .conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                self.root(),
                x,
                y,
                width,
                height,
                u32::MAX,
            )?
            .reply()?;
        let visual = self.conn.setup().roots[self.screen_index].root_visual;
        self.zimage(reply.depth, visual, rect.width, rect.height, reply.data)
    }

    fn window_placement(&self, window: u32) -> Result<Option<WindowPlacement>, XError> {
        let attributes = match self.conn.get_window_attributes(window)?.reply() {
            Ok(attributes) => attributes,
            Err(error) if is_x11_error(&error) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let geometry = self.conn.get_geometry(window)?.reply()?;
        let origin = self
            .conn
            .translate_coordinates(window, self.root(), 0, 0)?
            .reply()?;
        Ok(Some(WindowPlacement {
            rect: PixelRect {
                x: i32::from(origin.dst_x),
                y: i32::from(origin.dst_y),
                width: u32::from(geometry.width),
                height: u32::from(geometry.height),
            },
            border: u32::from(geometry.border_width),
            viewable: attributes.map_state == MapState::VIEWABLE,
            minimized: self.iconic(window)?,
            visual: attributes.visual,
        }))
    }

    fn compositor_present(&self) -> Result<bool, XError> {
        let selection = self.atom(&format!("_NET_WM_CM_S{}", self.screen_index))?;
        Ok(self.conn.get_selection_owner(selection)?.reply()?.owner != x11rb::NONE)
    }

    fn window_pixmap(
        &self,
        window: u32,
        placement: &WindowPlacement,
    ) -> Result<PixmapRead, XError> {
        if !self.composite {
            return Ok(PixmapRead::RedirectRefused);
        }
        match self
            .conn
            .composite_redirect_window(window, composite::Redirect::AUTOMATIC)?
            .check()
        {
            Ok(()) => {}
            Err(error) if is_x11_error(&error) => return Ok(PixmapRead::RedirectRefused),
            Err(error) => return Err(error.into()),
        }
        let read = self.read_pixmap(window, placement);
        self.conn
            .composite_unredirect_window(window, composite::Redirect::AUTOMATIC)?
            .check()?;
        read
    }

    fn client_windows(&self) -> Result<Vec<ClientWindow>, XError> {
        self.read_clients()
    }

    fn cursor(&self) -> Result<Option<CursorImage>, XError> {
        if !self.xfixes {
            return Ok(None);
        }
        let reply = self.conn.xfixes_get_cursor_image()?.reply()?;
        Ok(Some(CursorImage {
            x: i32::from(reply.x),
            y: i32::from(reply.y),
            xhot: u32::from(reply.xhot),
            yhot: u32::from(reply.yhot),
            width: u32::from(reply.width),
            height: u32::from(reply.height),
            argb: reply.cursor_image,
        }))
    }
}
