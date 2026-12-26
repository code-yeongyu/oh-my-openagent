//! The user's own keys and buttons, heard as XI2 raw events on a connection of its own. Two
//! readers use it: the stop chord ([`stop`]) and the watch for a user at work ([`watch`]).
//!
//! Only a physical device counts. XTEST devices, which any client can type through, are
//! ignored, and so is a device the server cannot describe.

pub mod chord;
#[cfg(test)]
pub(crate) mod fake;
pub mod stop;
#[cfg(test)]
mod tests;
pub mod watch;
mod xi2;

pub use self::xi2::Xi2Server;
use crate::capture::server::{XError, XServer};

/// Whether the server gets every key the user types. Xwayland does not: its compositor passes it the
/// keys typed into its own windows and nothing about the others. Asked of the server itself, since
/// `DISPLAY` can point anywhere. A server that cannot say counts as one that does not.
pub fn hears_every_key(server: &impl XServer) -> bool {
    let is_xwayland =
        |outputs: Vec<String>| outputs.iter().any(|name| name.starts_with("XWAYLAND"));
    !server.has_xwayland_extension() && server.output_names().is_ok_and(|names| !is_xwayland(names))
}

/// One event, in the order the server sent it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawEvent {
    Key {
        device: u16,
        code: u8,
        down: bool,
        time: u32,
    },
    /// A pointer button or a wheel step went down.
    Button {
        device: u16,
        time: u32,
    },
    /// Device ids may now name other devices.
    DevicesChanged,
    KeymapChanged,
    /// Another window became the active one.
    FrontChanged,
}

/// The core keyboard mapping.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyMap {
    pub min_keycode: u8,
    pub keysyms_per_keycode: u8,
    pub keysyms: Vec<u32>,
}

impl KeyMap {
    /// Every keycode that produces `keysym` in any column.
    pub fn codes(&self, keysym: u32) -> impl Iterator<Item = u8> + '_ {
        self.keysyms
            .chunks(usize::from(self.keysyms_per_keycode.max(1)))
            .enumerate()
            .filter(move |(_, column)| column.contains(&keysym))
            .filter_map(|(row, _)| u8::try_from(usize::from(self.min_keycode) + row).ok())
    }
}

/// The connection broke.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lost;

/// Opens one raw-event connection.
pub type OpenRaw = Box<dyn Fn() -> Result<Box<dyn RawServer>, XError> + Send>;

pub trait RawServer: Send {
    /// # Errors
    /// The connection broke.
    fn keymap(&mut self) -> Result<KeyMap, Lost>;

    /// The keys that are down on physical keyboards now.
    ///
    /// # Errors
    /// The connection broke.
    fn held(&mut self) -> Result<Vec<u8>, Lost>;

    /// The server's time. Every event it sent before is then ready for [`Self::next`].
    ///
    /// # Errors
    /// The connection broke.
    fn now(&mut self) -> Result<u32, Lost>;

    /// The next event already received, without waiting.
    ///
    /// # Errors
    /// The connection broke.
    fn next(&mut self) -> Result<Option<RawEvent>, Lost>;

    /// Whether `device` is a physical one; `None` when the server cannot say.
    fn physical(&mut self, device: u16) -> Option<bool>;

    /// The process of the active window.
    fn front(&mut self) -> Option<u32>;
}

/// The answers of [`RawServer::physical`], kept until the devices change.
#[derive(Debug, Default)]
pub(crate) struct Devices(std::collections::BTreeMap<u16, bool>);

impl Devices {
    /// Fails closed: an unknown device is not the user, and is asked about again next time.
    pub fn physical(&mut self, server: &mut dyn RawServer, device: u16) -> bool {
        if let Some(&known) = self.0.get(&device) {
            return known;
        }
        let answer = server.physical(device);
        if let Some(physical) = answer {
            self.0.insert(device, physical);
        }
        answer.unwrap_or(false)
    }

    pub fn changed(&mut self) {
        self.0.clear();
    }
}
