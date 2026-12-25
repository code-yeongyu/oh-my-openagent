//! The server's time, read from a window of ours: the server stamps each change of its properties.

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, WindowClass,
};
use x11rb::protocol::Event;

use crate::capture::server::XError;

pub struct ServerClock(u32);

impl ServerClock {
    /// # Errors
    /// The server refused the window.
    pub fn create(conn: &impl Connection, root: u32) -> Result<Self, XError> {
        let window = conn.generate_id()?;
        let events = CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE);
        conn.create_window(
            0,
            window,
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
        Ok(Self(window))
    }

    /// The time now. Every event the server sent before goes to `others`, in order.
    ///
    /// The answer to the check comes after the stamp, so the stamp is here by then or never comes.
    ///
    /// # Errors
    /// The connection broke, or the window is gone: any client can destroy it.
    pub fn now(
        &self,
        conn: &impl Connection,
        mut others: impl FnMut(&Event),
    ) -> Result<u32, XError> {
        conn.change_property(
            PropMode::REPLACE,
            self.0,
            AtomEnum::WM_NAME,
            AtomEnum::STRING,
            8,
            0,
            &[],
        )?
        .check()?;
        while let Some(event) = conn.poll_for_event()? {
            match event {
                Event::PropertyNotify(notify) if notify.window == self.0 => return Ok(notify.time),
                event => others(&event),
            }
        }
        Err(XError("the server did not stamp a property change".into()))
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    use std::sync::mpsc::channel;
    use std::time::Duration;

    use x11rb::protocol::xproto::{Property, PropertyNotifyEvent, Screen, Setup};
    use x11rb::protocol::xproto::{PROPERTY_NOTIFY_EVENT, UNMAP_NOTIFY_EVENT};
    use x11rb::rust_connection::{DefaultStream, RustConnection};
    use x11rb::x11_utils::Serialize;

    use super::*;

    const CLOCK: u32 = 7;
    const CHANGE_PROPERTY: u8 = 18;
    const GET_INPUT_FOCUS: u8 = 43;
    const BAD_WINDOW: u8 = 3;
    /// Ends a test whose call never returns.
    const HANG_GUARD: Duration = Duration::from_secs(10);

    #[derive(Clone, Copy)]
    enum Clock {
        Stamps(u32),
        IsGone,
        SaysNothing,
    }

    /// An X server that knows the two requests a time read makes.
    fn serve(mut client: UnixStream, clock: Clock) -> std::io::Result<()> {
        client.read_exact(&mut [0; 12])?;
        let mut setup = Setup {
            status: 1,
            protocol_major_version: 11,
            resource_id_mask: 0xffff,
            maximum_request_length: 0xffff,
            roots: vec![Screen::default()],
            ..Setup::default()
        };
        setup.length = u16::try_from((setup.serialize().len() - 8) / 4).expect("a short setup");
        client.write_all(&setup.serialize())?;
        for sequence in 1_u16.. {
            let mut head = [0; 4];
            client.read_exact(&mut head)?;
            let words = u16::from_ne_bytes([head[2], head[3]]);
            client.read_exact(&mut vec![0; usize::from(words) * 4 - 4])?;
            let mut answer = [0; 32];
            answer[2..4].copy_from_slice(&sequence.to_ne_bytes());
            match (head[0], clock) {
                (CHANGE_PROPERTY, Clock::Stamps(time)) => {
                    answer[0] = UNMAP_NOTIFY_EVENT;
                    client.write_all(&answer)?;
                    answer = (&PropertyNotifyEvent {
                        response_type: PROPERTY_NOTIFY_EVENT,
                        sequence,
                        window: CLOCK,
                        atom: AtomEnum::WM_NAME.into(),
                        time,
                        state: Property::NEW_VALUE,
                    })
                        .into();
                }
                (CHANGE_PROPERTY, Clock::IsGone) => answer[1] = BAD_WINDOW,
                (CHANGE_PROPERTY, Clock::SaysNothing) => continue,
                (GET_INPUT_FOCUS, _) => answer[0] = 1,
                (request, _) => panic!("request {request}"),
            }
            client.write_all(&answer)?;
        }
        Ok(())
    }

    /// The time read from `clock`, and how many other events came before it.
    fn read(clock: Clock) -> (Result<u32, XError>, usize) {
        let (ours, theirs) = UnixStream::pair().expect("a socket");
        // It ends with the connection.
        std::thread::spawn(move || serve(theirs, clock));
        let (tell, told) = channel();
        std::thread::spawn(move || {
            let (stream, _) = DefaultStream::from_unix_stream(ours).expect("a stream");
            let conn = RustConnection::connect_to_stream(stream, 0).expect("connected");
            let mut others = 0;
            let time = ServerClock(CLOCK).now(&conn, |_| others += 1);
            tell.send((time, others)).expect("the test listens");
        });
        told.recv_timeout(HANG_GUARD)
            .expect("an answer, not a wait for ever")
    }

    #[test]
    fn the_time_comes_after_every_event_sent_before_it() {
        assert_eq!(read(Clock::Stamps(1234)), (Ok(1234), 1));
    }

    #[test]
    fn a_destroyed_clock_window_is_an_error() {
        assert!(read(Clock::IsGone).0.is_err());
    }

    #[test]
    fn a_change_the_server_does_not_stamp_is_an_error() {
        assert!(read(Clock::SaysNothing).0.is_err());
    }
}
