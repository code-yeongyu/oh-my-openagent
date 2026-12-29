//! The live [`XServer`] over a pure-Rust x11rb connection. The connection is the capture's
//! own: events polled during the Damage wait belong to it alone.

use x11rb::connection::{Connection, RequestConnection};
use x11rb::errors::{ConnectError, ConnectionError, ReplyError, ReplyOrIdError};
use x11rb::protocol::composite::{self, ConnectionExt as _};
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::randr::{self, ConnectionExt as _};
use x11rb::protocol::res::{self, ClientIdMask, ClientIdSpec, ConnectionExt as _};
use x11rb::protocol::xfixes::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, ImageOrder};
use x11rb::rust_connection::RustConnection;

use super::server::{ChannelMasks, XError, ZImage};

const ICONIC_STATE: u32 = 3;
/// Only Xwayland has it, and older versions do not. It carries no requests.
const XWAYLAND: &str = "XWAYLAND";

macro_rules! from_error {
    ($($kind:ty),*) => {$(
        impl From<$kind> for XError {
            fn from(error: $kind) -> Self {
                Self(error.to_string())
            }
        }
    )*};
}
from_error!(ConnectError, ConnectionError, ReplyError, ReplyOrIdError);

pub(super) fn is_x11_error(error: &ReplyError) -> bool {
    matches!(error, ReplyError::X11Error(_))
}

pub(super) fn coordinate(value: i32) -> Result<i16, XError> {
    i16::try_from(value).map_err(|_| XError(format!("coordinate {value} is outside the X range")))
}

pub(super) fn extent(value: u32) -> Result<u16, XError> {
    u16::try_from(value).map_err(|_| XError(format!("extent {value} is outside the X range")))
}

/// A connection to one X display with the extensions the capture uses.
pub struct X11Connection {
    pub(crate) conn: RustConnection,
    pub(super) screen_index: usize,
    pub(super) composite: bool,
    pub(super) damage: bool,
    pub(super) xfixes: bool,
    pub(super) randr: bool,
    pub(super) xwayland: bool,
    /// X-Resource 1.2 answered: the server can name the process behind a window.
    res: bool,
}

impl X11Connection {
    /// Connects to `display` (the `DISPLAY` value) and negotiates the extensions.
    ///
    /// # Errors
    /// The display cannot be reached.
    pub fn connect(display: &str) -> Result<Self, XError> {
        let (conn, screen_index) = x11rb::connect(Some(display))?;
        let present =
            |name: &'static str| conn.extension_information(name).ok().flatten().is_some();
        let composite = present(composite::X11_EXTENSION_NAME)
            && conn
                .composite_query_version(0, 4)
                .map(|c| c.reply().is_ok())
                .unwrap_or(false);
        let xfixes = present(xfixes::X11_EXTENSION_NAME)
            && conn
                .xfixes_query_version(4, 0)
                .map(|c| c.reply().is_ok())
                .unwrap_or(false);
        let damage = present(damage::X11_EXTENSION_NAME)
            && conn
                .damage_query_version(1, 1)
                .map(|c| c.reply().is_ok())
                .unwrap_or(false);
        let randr = present(randr::X11_EXTENSION_NAME)
            && conn
                .randr_query_version(1, 5)
                .map(|c| c.reply().is_ok())
                .unwrap_or(false);
        let res = present(res::X11_EXTENSION_NAME)
            && conn
                .res_query_version(1, 2)
                .map(|c| c.reply().is_ok())
                .unwrap_or(false);
        let xwayland = present(XWAYLAND);
        Ok(Self {
            conn,
            screen_index,
            composite,
            damage,
            xfixes,
            randr,
            xwayland,
            res,
        })
    }

    pub(crate) const fn has_shapes_and_damage(&self) -> bool {
        self.xfixes && self.damage
    }

    /// The local process that owns `window`, as the server knows it and not as the client says in
    /// `_NET_WM_PID`. `None` for a window that is gone and for a client with no local pid.
    ///
    /// # Errors
    /// The request failed.
    pub(crate) fn client_pid(&self, window: u32) -> Result<Option<u32>, XError> {
        if !self.res {
            return Ok(None);
        }
        let spec = ClientIdSpec {
            client: window,
            mask: ClientIdMask::LOCAL_CLIENT_PID,
        };
        match self.conn.res_query_client_ids(&[spec])?.reply() {
            Ok(reply) => Ok(reply
                .ids
                .iter()
                .find_map(|id| id.value.first().copied())
                .filter(|&pid| pid != 0)),
            Err(error) if is_x11_error(&error) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn root(&self) -> u32 {
        self.conn.setup().roots[self.screen_index].root
    }

    fn masks_of(&self, visual: u32) -> ChannelMasks {
        self.conn
            .setup()
            .roots
            .iter()
            .flat_map(|screen| &screen.allowed_depths)
            .flat_map(|depth| &depth.visuals)
            .find(|candidate| candidate.visual_id == visual)
            .map_or(
                ChannelMasks {
                    red: 0x00FF_0000,
                    green: 0x0000_FF00,
                    blue: 0x0000_00FF,
                },
                |found| ChannelMasks {
                    red: found.red_mask,
                    green: found.green_mask,
                    blue: found.blue_mask,
                },
            )
    }

    pub(super) fn zimage(
        &self,
        depth: u8,
        visual: u32,
        width: u32,
        height: u32,
        data: Vec<u8>,
    ) -> Result<ZImage, XError> {
        let setup = self.conn.setup();
        let format = setup
            .pixmap_formats
            .iter()
            .find(|format| format.depth == depth)
            .ok_or_else(|| XError(format!("no pixmap format for depth {depth}")))?;
        Ok(ZImage {
            width,
            height,
            bits_per_pixel: format.bits_per_pixel,
            scanline_pad: format.scanline_pad,
            msb_first: setup.image_byte_order == ImageOrder::MSB_FIRST,
            masks: self.masks_of(visual),
            data,
        })
    }

    pub(crate) fn atom(&self, name: &str) -> Result<u32, XError> {
        Ok(self.conn.intern_atom(false, name.as_bytes())?.reply()?.atom)
    }

    pub(super) fn iconic(&self, window: u32) -> Result<bool, XError> {
        let wm_state = self.atom("WM_STATE")?;
        let state = self
            .conn
            .get_property(false, window, wm_state, wm_state, 0, 2)?
            .reply()?;
        if state.value32().and_then(|mut values| values.next()) == Some(ICONIC_STATE) {
            return Ok(true);
        }
        let net_state = self.atom("_NET_WM_STATE")?;
        let hidden = self.atom("_NET_WM_STATE_HIDDEN")?;
        let states = self
            .conn
            .get_property(false, window, net_state, AtomEnum::ATOM, 0, 64)?
            .reply()?;
        Ok(states
            .value32()
            .is_some_and(|mut values| values.any(|atom| atom == hidden)))
    }
}
