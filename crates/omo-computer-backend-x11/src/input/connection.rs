//! The live [`InputServer`]: a connection of its own that only reads and sends events.

use std::path::Path;

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ButtonPressEvent, ConnectionExt as _, CreateWindowAux, EnterNotifyEvent, EventMask,
    KeyButMask, NotifyDetail, NotifyMode, PropMode, WindowClass, BUTTON_PRESS_EVENT,
    BUTTON_RELEASE_EVENT, ENTER_NOTIFY_EVENT, LEAVE_NOTIFY_EVENT, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

use crate::capture::server::{WindowPlacement, XError, XServer};
use crate::capture::X11Connection;
use omo_computer_backend_atspi::process::ClientProcess;

use super::server::{Click, Hit, InputServer, RootPoint};
use super::toolkit::{self, Evidence};

/// Widget trees are far shallower; the bound only ends a walk through a tree changing under it.
const MAX_DEPTH: usize = 64;
/// `same-screen` without `focus`: a crossing that claims the focus would make a toolkit act as
/// if the window had it.
const SAME_SCREEN: u8 = 2;

pub struct InputConnection {
    windows: X11Connection,
    /// A window of ours whose property changes the server stamps with its time.
    clock: u32,
}

impl InputConnection {
    /// # Errors
    /// The display cannot be reached.
    pub fn connect(display: &str) -> Result<Self, XError> {
        let windows = X11Connection::connect(display)?;
        let conn = &windows.conn;
        let clock = conn.generate_id()?;
        let events = CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE);
        let root = windows.screen().root;
        conn.create_window(
            0,
            clock,
            root,
            -1,
            -1,
            1,
            1,
            0,
            WindowClass::INPUT_ONLY,
            0,
            &events,
        )?
        .check()?;
        Ok(Self { windows, clock })
    }

    fn conn(&self) -> &RustConnection {
        &self.windows.conn
    }

    /// The server's time now. Toolkits tell a double click from two clicks by event times.
    fn time(&self) -> Result<u32, XError> {
        let name = AtomEnum::WM_NAME;
        self.conn().change_property(
            PropMode::REPLACE,
            self.clock,
            name,
            AtomEnum::STRING,
            8,
            0,
            &[],
        )?;
        self.conn().flush()?;
        loop {
            if let Event::PropertyNotify(notify) = self.conn().wait_for_event()? {
                if notify.window == self.clock {
                    return Ok(notify.time);
                }
            }
        }
    }

    fn takes_buttons(&self, window: u32) -> Result<bool, XError> {
        let selected = self
            .conn()
            .get_window_attributes(window)?
            .reply()?
            .all_event_masks;
        Ok(selected.contains(EventMask::BUTTON_PRESS)
            && selected.contains(EventMask::BUTTON_RELEASE))
    }
}

impl InputServer for InputConnection {
    fn client(&self, window: u32) -> Result<Option<ClientProcess>, XError> {
        Ok(self.windows.client_pid(window)?.map(ClientProcess::read))
    }

    fn placement(&self, window: u32) -> Result<Option<WindowPlacement>, XError> {
        self.windows.window_placement(window)
    }

    fn evidence(&self, pid: u32) -> Option<Evidence> {
        toolkit::read(Path::new("/proc"), pid)
    }

    fn hit(&self, target: u32, at: RootPoint) -> Result<Option<Hit>, XError> {
        let root = self.windows.screen().root;
        let mut listening = None;
        let mut window = target;
        for _ in 0..MAX_DEPTH {
            let found = self
                .conn()
                .translate_coordinates(root, window, at.x, at.y)?
                .reply()?;
            if self.takes_buttons(window)? {
                listening = Some(Hit {
                    window,
                    local: RootPoint {
                        x: found.dst_x,
                        y: found.dst_y,
                    },
                });
            }
            if found.child == x11rb::NONE {
                break;
            }
            window = found.child;
        }
        Ok(listening)
    }

    fn deliver(&self, click: Click) -> Result<(), XError> {
        let Click {
            hit,
            root: at,
            button,
        } = click;
        let (conn, root, time) = (self.conn(), self.windows.screen().root, self.time()?);
        let none = KeyButMask::default();
        let held = KeyButMask::from(1_u16 << (7 + u16::from(button)));
        let crossing = |response_type| EnterNotifyEvent {
            response_type,
            detail: NotifyDetail::NONLINEAR,
            sequence: 0,
            time,
            root,
            event: hit.window,
            child: x11rb::NONE,
            root_x: at.x,
            root_y: at.y,
            event_x: hit.local.x,
            event_y: hit.local.y,
            state: none,
            mode: NotifyMode::NORMAL,
            same_screen_focus: SAME_SCREEN,
        };
        // Motion shares the layout of a button event.
        let press = |response_type, detail, state| ButtonPressEvent {
            response_type,
            detail,
            sequence: 0,
            time,
            root,
            event: hit.window,
            child: x11rb::NONE,
            root_x: at.x,
            root_y: at.y,
            event_x: hit.local.x,
            event_y: hit.local.y,
            state,
            same_screen: true,
        };
        let send = |mask, event: [u8; 32]| conn.send_event(false, hit.window, mask, event);
        let sent = [
            send(EventMask::ENTER_WINDOW, crossing(ENTER_NOTIFY_EVENT).into())?,
            send(
                EventMask::POINTER_MOTION,
                press(MOTION_NOTIFY_EVENT, 0, none).into(),
            )?,
            send(
                EventMask::BUTTON_PRESS,
                press(BUTTON_PRESS_EVENT, button, none).into(),
            )?,
            send(
                EventMask::BUTTON_RELEASE,
                press(BUTTON_RELEASE_EVENT, button, held).into(),
            )?,
            send(EventMask::LEAVE_WINDOW, crossing(LEAVE_NOTIFY_EVENT).into())?,
        ];
        for event in sent {
            event.check()?;
        }
        Ok(())
    }
}
