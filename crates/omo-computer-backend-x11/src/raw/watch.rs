//! When the user last worked in which application, so a call never lands in an application the
//! user is typing in.

use std::collections::BTreeMap;
use std::io::Write as _;

use super::{Devices, Lost, RawEvent, RawServer};

pub struct UserWatch {
    server: Box<dyn RawServer>,
    devices: Devices,
    front: Option<u32>,
    /// The clock time of the last physical input by the process it went to.
    last: BTreeMap<u32, u64>,
}

impl UserWatch {
    #[must_use]
    pub fn new(mut server: Box<dyn RawServer>) -> Self {
        let front = server.front();
        Self {
            server,
            devices: Devices::default(),
            front,
            last: BTreeMap::new(),
        }
    }

    /// The process of the active window now.
    pub fn front(&mut self) -> Option<u32> {
        self.server.front()
    }

    /// The last physical key or button `pid` got while in front, on the clock that reads
    /// `now_ms`. A watch that lost its server keeps what it heard before.
    pub fn last_input(&mut self, pid: u32, now_ms: u64) -> Option<u64> {
        if let Err(Lost) = self.drain(now_ms) {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-x11: the user watch lost its connection"
            );
        }
        self.last.get(&pid).copied()
    }

    fn drain(&mut self, now_ms: u64) -> Result<(), Lost> {
        let server_now = self.server.now()?;
        while let Some(event) = self.server.next()? {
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
                        .filter(|_| self.devices.physical(self.server.as_mut(), device))
                    {
                        let age = u64::from(server_now.wrapping_sub(time));
                        self.last.insert(front, now_ms.saturating_sub(age));
                    }
                }
                RawEvent::FrontChanged => self.front = self.server.front(),
                RawEvent::DevicesChanged => self.devices.changed(),
                RawEvent::Key { down: false, .. } | RawEvent::KeymapChanged => {}
            }
        }
        Ok(())
    }
}
