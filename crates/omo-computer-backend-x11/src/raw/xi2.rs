//! The live [`RawServer`].

use std::collections::VecDeque;

use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::xinput::{
    self, ConnectionExt as _, Device, DeviceType, XIDeviceInfo, XIEventMask,
};
use x11rb::protocol::xproto::{AtomEnum, ChangeWindowAttributesAux, ConnectionExt as _, EventMask};
use x11rb::protocol::Event;

use super::{KeyMap, Lost, RawEvent, RawServer};
use crate::capture::server::{XError, XServer};
use crate::capture::X11Connection;
use crate::server_time::ServerClock;

/// The property the X server sets on every XTEST device.
const XTEST_PROPERTY: &str = "XTEST Device";

pub struct Xi2Server {
    x: X11Connection,
    clock: ServerClock,
    active_window: u32,
    xtest_device: u32,
    queue: VecDeque<RawEvent>,
}

fn lost<E>(_error: E) -> Lost {
    Lost
}

impl Xi2Server {
    /// Selects raw keys and buttons, device changes and the active window on the root.
    ///
    /// # Errors
    /// The display cannot be reached, or its raw events are ones a grab swallows (XI < 2.1).
    pub fn connect(display: &str) -> Result<Self, XError> {
        let x = X11Connection::connect(display)?;
        if x.conn
            .extension_information(xinput::X11_EXTENSION_NAME)?
            .is_none()
        {
            return Err(XError("no XInput extension".into()));
        }
        let version = x.conn.xinput_xi_query_version(2, 2)?.reply()?;
        if (version.major_version, version.minor_version) < (2, 1) {
            return Err(XError("XInput older than 2.1".into()));
        }
        let root = x.screen().root;
        let raw = XIEventMask::RAW_KEY_PRESS
            | XIEventMask::RAW_KEY_RELEASE
            | XIEventMask::RAW_BUTTON_PRESS;
        let masks = [
            xinput::EventMask {
                deviceid: Device::ALL_MASTER.into(),
                mask: vec![raw],
            },
            xinput::EventMask {
                deviceid: Device::ALL.into(),
                mask: vec![XIEventMask::HIERARCHY],
            },
        ];
        x.conn.xinput_xi_select_events(root, &masks)?.check()?;
        let properties = EventMask::PROPERTY_CHANGE;
        let watch = ChangeWindowAttributesAux::new().event_mask(properties);
        x.conn.change_window_attributes(root, &watch)?.check()?;
        let clock = ServerClock::create(&x.conn, root)?;
        let (active_window, xtest_device) =
            (x.atom("_NET_ACTIVE_WINDOW")?, x.atom(XTEST_PROPERTY)?);
        Ok(Self {
            x,
            clock,
            active_window,
            xtest_device,
            queue: VecDeque::new(),
        })
    }

    fn keep(&mut self, event: &Event) {
        let code = |detail: u32| u8::try_from(detail).unwrap_or(0);
        let event = match event {
            Event::XinputRawKeyPress(raw) => RawEvent::Key {
                device: raw.sourceid,
                code: code(raw.detail),
                down: true,
                time: raw.time,
            },
            Event::XinputRawKeyRelease(raw) => RawEvent::Key {
                device: raw.sourceid,
                code: code(raw.detail),
                down: false,
                time: raw.time,
            },
            Event::XinputRawButtonPress(raw) => RawEvent::Button {
                device: raw.sourceid,
                time: raw.time,
            },
            Event::XinputHierarchy(_) => RawEvent::DevicesChanged,
            Event::MappingNotify(_) => RawEvent::KeymapChanged,
            Event::PropertyNotify(notify) if notify.atom == self.active_window => {
                RawEvent::FrontChanged
            }
            _ => return,
        };
        self.queue.push_back(event);
    }
}

impl RawServer for Xi2Server {
    fn keymap(&mut self) -> Result<KeyMap, Lost> {
        let (min, max) = (
            self.x.conn.setup().min_keycode,
            self.x.conn.setup().max_keycode,
        );
        let count = max.saturating_sub(min).saturating_add(1);
        let reply = self
            .x
            .conn
            .get_keyboard_mapping(min, count)
            .map_err(lost)?
            .reply()
            .map_err(lost)?;
        Ok(KeyMap {
            min_keycode: min,
            keysyms_per_keycode: reply.keysyms_per_keycode,
            keysyms: reply.keysyms,
        })
    }

    fn held(&mut self) -> Result<Vec<u8>, Lost> {
        let conn = &self.x.conn;
        let all = conn.xinput_xi_query_device(Device::ALL).map_err(lost)?;
        let devices = all.reply().map_err(lost)?.infos;
        let is_keyboard = |device: &XIDeviceInfo| {
            [DeviceType::SLAVE_KEYBOARD, DeviceType::FLOATING_SLAVE].contains(&device.type_)
        };
        let mut held = Vec::new();
        for device in devices.iter().filter(|device| is_keyboard(device)) {
            let Ok(id) = u8::try_from(device.deviceid) else {
                continue;
            };
            if self.physical(device.deviceid) != Some(true) {
                continue;
            }
            let state = self.x.conn.xinput_query_device_state(id).map_err(lost)?;
            // A device that went away in between holds nothing.
            let classes = state
                .reply()
                .map_or_else(|_| Vec::new(), |reply| reply.classes);
            for keys in classes.iter().filter_map(|class| class.data.as_key()) {
                held.extend(
                    (0..=u8::MAX)
                        .filter(|code| keys.keys[usize::from(code / 8)] & (1 << (code % 8)) != 0),
                );
            }
        }
        Ok(held)
    }

    fn now(&mut self) -> Result<u32, Lost> {
        let mut arrived = Vec::new();
        let keep = |event: &Event| arrived.push(event.clone());
        let time = self.clock.now(&self.x.conn, keep);
        for event in &arrived {
            self.keep(event);
        }
        time.map_err(lost)
    }

    fn next(&mut self) -> Result<Option<RawEvent>, Lost> {
        Ok(self.queue.pop_front())
    }

    fn physical(&mut self, device: u16) -> Option<bool> {
        let any = u32::from(AtomEnum::ANY);
        let property = self
            .x
            .conn
            .xinput_xi_get_property(device, false, self.xtest_device, any, 0, 1)
            .ok()?;
        Some(property.reply().ok()?.type_ == u32::from(AtomEnum::NONE))
    }

    fn front(&mut self) -> Option<u32> {
        let window = self.x.active_window().ok()??;
        self.x.client_pid(window).ok()?
    }
}
