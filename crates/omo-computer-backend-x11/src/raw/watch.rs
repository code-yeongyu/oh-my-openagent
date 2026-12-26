//! When the user last worked in which application, so a call never lands in an application the
//! user is typing in.

use std::collections::BTreeMap;
use std::io::Write as _;

use super::{Devices, Lost, OpenRaw, RawEvent, RawServer};

pub struct UserWatch {
    open: OpenRaw,
    /// `None` while there is no connection.
    server: Option<Box<dyn RawServer>>,
    devices: Devices,
    front: Option<u32>,
    /// The clock time of the last physical input by the process it went to.
    last: BTreeMap<u32, u64>,
}

impl UserWatch {
    #[must_use]
    pub fn new(open: OpenRaw) -> Self {
        let mut watch = Self {
            open,
            server: None,
            devices: Devices::default(),
            front: None,
            last: BTreeMap::new(),
        };
        watch.connect();
        watch
    }

    fn connect(&mut self) {
        self.server = (self.open)()
            .map_err(|error| {
                let _ = writeln!(
                    std::io::stderr(),
                    "omo-computer-backend-x11: no user watch: {error}"
                );
            })
            .ok();
        self.devices = Devices::default();
        self.front = self.front();
    }

    /// The process of the active window now.
    pub fn front(&mut self) -> Option<u32> {
        self.server.as_mut()?.front()
    }

    /// Whether it heard everything the user did since the last look. If not, it connects again, and
    /// the process in front counts as used at `now_ms`: nobody knows what it got meanwhile.
    pub fn hears(&mut self, now_ms: u64) -> bool {
        if self.drain(now_ms).is_ok() {
            return true;
        }
        self.connect();
        if let Some(front) = self.front {
            self.last.insert(front, now_ms);
        }
        false
    }

    /// The last physical key or button `pid` got while in front, on the clock that reads
    /// `now_ms`.
    pub fn last_input(&mut self, pid: u32, now_ms: u64) -> Option<u64> {
        self.hears(now_ms);
        self.last.get(&pid).copied()
    }

    fn drain(&mut self, now_ms: u64) -> Result<(), Lost> {
        let server = self.server.as_mut().ok_or(Lost)?;
        let server_now = server.now()?;
        while let Some(event) = server.next()? {
            match event {
                RawEvent::Key {
                    device,
                    down: true,
                    time,
                    ..
                }
                | RawEvent::Button { device, time } => {
                    if let Some(front) = self
                        .front
                        .filter(|_| self.devices.physical(server.as_mut(), device))
                    {
                        let age = u64::from(server_now.wrapping_sub(time));
                        self.last.insert(front, now_ms.saturating_sub(age));
                    }
                }
                RawEvent::FrontChanged => self.front = server.front(),
                RawEvent::DevicesChanged => self.devices.changed(),
                RawEvent::Key { down: false, .. } | RawEvent::KeymapChanged => {}
            }
        }
        Ok(())
    }
}
