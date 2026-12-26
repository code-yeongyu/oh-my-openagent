//! The portal's interfaces. Every request is answered the way the portal does it.

use std::collections::HashMap;
use std::sync::Arc;

use zbus::message::Header;
use zbus::zvariant::{OwnedObjectPath, Value};
use zbus::{fdo, interface, Connection};

use super::{Answer, Options, Shared, PATH};

pub(super) type Results = HashMap<&'static str, Value<'static>>;

pub(super) fn name<'a>(options: &'a Options, key: &str) -> &'a str {
    let value = options.get(key).expect("a handle token");
    value.downcast_ref::<&str>().expect("a string")
}

pub(super) fn sender(header: &Header<'_>) -> String {
    let sender = header.sender().expect("a sender");
    sender.trim_start_matches(':').replace('.', "_")
}

/// Answers a request the way the portal does: with a signal on the request's own path.
pub(super) async fn respond(
    to: (&Connection, &Header<'_>, &Options),
    desk: &Shared,
    answer: Answer,
    results: Results,
) -> fdo::Result<OwnedObjectPath> {
    let (connection, header, options) = to;
    let token = name(options, "handle_token");
    let path = format!("{PATH}/request/{}/{token}", sender(header));
    let body = match answer {
        Answer::Yes => (0_u32, results),
        Answer::No => (1, Results::new()),
        Answer::Error => (2, Results::new()),
        Answer::Absent => return Err(fdo::Error::UnknownMethod("no such portal".to_owned())),
        Answer::Silent => {
            let object = Request(Arc::clone(desk), path.clone());
            connection.object_server().at(path.as_str(), object).await?;
            desk.change(|desk| desk.waiting.push(path.clone()));
            return Ok(OwnedObjectPath::try_from(path).expect("path"));
        }
    };
    let interface = "org.freedesktop.portal.Request";
    connection
        .emit_signal(
            header.sender().cloned(),
            path.as_str(),
            interface,
            "Response",
            &body,
        )
        .await?;
    Ok(OwnedObjectPath::try_from(path).expect("path"))
}

pub(super) async fn create_session(
    to: (&Connection, &Header<'_>, &Options),
    desk: &Shared,
    interface: &str,
) -> fdo::Result<OwnedObjectPath> {
    let (connection, header, options) = to;
    let token = name(options, "session_handle_token");
    let path = format!("{PATH}/session/{}/{token}", sender(header));
    let object = Session(Arc::clone(desk), path.clone());
    connection.object_server().at(path.as_str(), object).await?;
    desk.change(|desk| {
        desk.calls.push(format!("CreateSession {interface}"));
        desk.sessions.push((path.clone(), interface.to_owned()));
        desk.owner = header.sender().map(ToString::to_string);
    });
    let results = Results::from([("session_handle", Value::from(path))]);
    respond(to, desk, Answer::Yes, results).await
}

struct Request(Shared, String);

#[interface(name = "org.freedesktop.portal.Request")]
impl Request {
    fn close(&self) {
        self.0.change(|desk| {
            desk.calls.push("Request.Close".to_owned());
            desk.waiting.retain(|open| *open != self.1);
        });
    }
}

struct Session(Shared, String);

#[interface(name = "org.freedesktop.portal.Session")]
impl Session {
    fn close(&self) {
        self.0.change(|desk| {
            desk.calls.push("Session.Close".to_owned());
            desk.sessions.retain(|(open, _)| *open != self.1);
            for id in desk.lists.remove(&self.1).unwrap_or_default() {
                desk.bound.remove(&id);
            }
        });
    }
}

/// Every desktop here offers a keyboard, so a test can tell that nobody asked for it.
pub struct RemoteDesktop(pub Shared);

#[interface(name = "org.freedesktop.portal.RemoteDesktop")]
impl RemoteDesktop {
    #[zbus(property, name = "version")]
    fn version(&self) -> u32 {
        2
    }

    #[zbus(property)]
    fn available_device_types(&self) -> u32 {
        7
    }

    async fn create_session(
        &self,
        options: Options,
        #[zbus(header)] header: Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> fdo::Result<OwnedObjectPath> {
        create_session((connection, &header, &options), &self.0, "keyboard").await
    }
}

pub struct Screenshot(pub Shared);

#[interface(name = "org.freedesktop.portal.Screenshot")]
impl Screenshot {
    #[zbus(property, name = "version")]
    fn version(&self) -> fdo::Result<u32> {
        match self.0.lock().script.screenshot {
            Answer::Absent => Err(fdo::Error::UnknownInterface("no such portal".to_owned())),
            _ => Ok(2),
        }
    }

    async fn screenshot(
        &self,
        _parent: String,
        options: Options,
        #[zbus(header)] header: Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> fdo::Result<OwnedObjectPath> {
        let file = tempfile::Builder::new().suffix(".png").tempfile();
        let (_, path) = file.expect("file").keep().expect("kept");
        let answer = self.0.change(|desk| {
            std::fs::write(&path, &desk.script.picture).expect("picture");
            desk.calls.push(format!("Screenshot {}", path.display()));
            desk.script.screenshot
        });
        let uri = format!("file://{}", path.display());
        let results = Results::from([("uri", Value::from(uri))]);
        respond((connection, &header, &options), &self.0, answer, results).await
    }
}
