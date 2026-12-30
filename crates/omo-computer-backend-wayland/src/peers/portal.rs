//! A scripted `org.freedesktop.portal.Desktop`.

mod interfaces;
mod shortcuts;

use std::collections::HashMap;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use zbus::blocking::connection::Builder;
use zbus::zvariant::{ObjectPath, OwnedValue, Value};

use self::interfaces::{RemoteDesktop, Screenshot};
use self::shortcuts::{GlobalAccel, GlobalShortcuts, Registry};
use super::Watched;

pub const NAME: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const KEY_SERVICE: &str = "org.kde.kglobalaccel";
type Options = HashMap<String, OwnedValue>;

/// How the user, or the desktop, answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Yes,
    No,
    /// The dialog stays open.
    Silent,
    /// The desktop could not do it.
    Error,
    /// The desktop has no such portal.
    Absent,
}

pub struct Script {
    pub stop: Answer,
    /// The keys the compositor says it bound.
    pub stop_keys: &'static str,
    /// Another application has those keys. KDE lists them as if they were ours.
    pub taken: bool,
    /// The desktop has KDE's key service.
    pub kde: bool,
    /// `No` when no desktop file names the program, `Error` when the connection has another
    /// program's name, `Absent` on a portal from before 1.19.
    pub registry: Answer,
    pub screenshot: Answer,
    pub picture: Vec<u8>,
}

impl Default for Script {
    fn default() -> Self {
        Self {
            stop: Answer::Yes,
            stop_keys: "Ctrl+Alt+Shift+Esc",
            taken: false,
            kde: true,
            registry: Answer::Yes,
            screenshot: Answer::Yes,
            picture: Vec::new(),
        }
    }
}

#[derive(Default)]
pub struct Desk {
    pub script: Script,
    /// The call the portal does not get on with, and the ones that wait in it.
    stuck_in: Option<&'static str>,
    held: Vec<Waker>,
    /// Every call, in order: the method, with the detail a test looks at.
    pub calls: Vec<String>,
    /// Open sessions by path, with the interface they belong to.
    pub sessions: Vec<(String, String)>,
    /// The app id each caller registered.
    pub apps: HashMap<String, String>,
    /// The shortcuts each session asked for last.
    pub lists: HashMap<String, Vec<String>>,
    /// The shortcuts that work, with the session that hears each. As KDE does it, an app has one
    /// set of them: a session's list replaces it, and a session that closes silences its own.
    pub bound: HashMap<String, String>,
    /// Where each session's owner listens.
    owner: Option<String>,
    pub waiting: Vec<String>,
}

impl Desk {
    pub fn count(&self, call: &str) -> usize {
        let calls = self.calls.iter();
        calls.filter(|made| made.starts_with(call)).count()
    }
}

pub type Shared = Arc<Watched<Desk>>;

/// Hangs for as long as the portal is stuck in `call`.
async fn get_to(desk: &Shared, call: &str) {
    let ready = |context: &mut Context<'_>| {
        desk.change(|desk| {
            if desk.stuck_in != Some(call) {
                return Poll::Ready(());
            }
            desk.held.push(context.waker().clone());
            Poll::Pending
        })
    };
    std::future::poll_fn(ready).await;
}

pub struct FakePortal {
    connection: zbus::blocking::Connection,
    pub desk: Shared,
}

impl FakePortal {
    pub fn start(address: &str, script: Script) -> Self {
        let kde = script.kde;
        let desk: Shared = Arc::new(Watched::new(Desk {
            script,
            ..Desk::default()
        }));
        let remote = RemoteDesktop(Arc::clone(&desk));
        let connection = Builder::address(address)
            .and_then(|bus| bus.serve_at(PATH, remote))
            .and_then(|bus| bus.serve_at(PATH, GlobalShortcuts(Arc::clone(&desk))))
            .and_then(|bus| bus.serve_at(PATH, Screenshot(Arc::clone(&desk))))
            .and_then(|bus| bus.serve_at(PATH, Registry(Arc::clone(&desk))))
            .and_then(|bus| bus.serve_at("/kglobalaccel", GlobalAccel(Arc::clone(&desk))))
            .and_then(|bus| bus.name(NAME))
            .and_then(|bus| match kde {
                true => bus.name(KEY_SERVICE),
                false => Ok(bus),
            })
            .and_then(Builder::build)
            .expect("portal");
        Self { connection, desk }
    }

    fn emit<B: serde::Serialize + zbus::zvariant::DynamicType>(
        &self,
        from: &zbus::blocking::Connection,
        (path, interface, member): (&str, &str, &str),
        body: &B,
    ) {
        let owner = self.desk.lock().owner.clone().expect("a client");
        from.emit_signal(Some(owner.as_str()), path, interface, member, body)
            .expect("signal");
    }

    fn press_from(&self, from: &zbus::blocking::Connection, id: &str) {
        let session = self.desk.lock().bound[id].clone();
        let session = ObjectPath::try_from(session).expect("path");
        let interface = "org.freedesktop.portal.GlobalShortcuts";
        let body = (session, id, 0_u64, Options::new());
        self.emit(from, (PATH, interface, "Activated"), &body);
    }

    /// The user presses the keys of `id`.
    pub fn press(&self, id: &str) {
        self.press_from(&self.connection, id);
    }

    /// Another program on the bus sends what looks like that key press.
    pub fn forge(&self, address: &str, id: &str) {
        let other = Builder::address(address)
            .and_then(Builder::build)
            .expect("another program");
        self.press_from(&other, id);
        // The bus handles one connection's messages in order: the signal was passed on by now.
        let bus = Some("org.freedesktop.DBus");
        other
            .call_method(bus, "/org/freedesktop/DBus", bus, "GetId", &())
            .expect("the bus");
    }

    /// The desktop closes the one open session of `interface`.
    pub fn revoke(&self, interface: &str) {
        let path = self.desk.change(|desk| {
            let mut open = desk.sessions.iter();
            let at = open.position(|(_, of)| of == interface).expect("a session");
            desk.sessions.remove(at).0
        });
        let member = (path.as_str(), "org.freedesktop.portal.Session", "Closed");
        self.emit(&self.connection, member, &Options::new());
    }

    /// The user takes the keys of `id` away in the desktop's settings.
    pub fn unbind(&self, id: &str) {
        let (session, left) = self.desk.change(|desk| {
            let session = desk.bound.remove(id).expect("bound");
            let left: Vec<String> = desk.bound.keys().cloned().collect();
            (session, left)
        });
        let keys = |id: String| {
            let facts = HashMap::from([("trigger_description", Value::from("some keys"))]);
            (id, facts)
        };
        let left: Vec<_> = left.into_iter().map(keys).collect();
        let body = (ObjectPath::try_from(session).expect("path"), left);
        let interface = "org.freedesktop.portal.GlobalShortcuts";
        self.emit(
            &self.connection,
            (PATH, interface, "ShortcutsChanged"),
            &body,
        );
    }

    /// The portal hangs in `call`, or in none any more.
    pub fn hang_in(&self, call: Option<&'static str>) {
        let held = self.desk.change(|desk| {
            desk.stuck_in = call;
            std::mem::take(&mut desk.held)
        });
        held.into_iter().for_each(Waker::wake);
    }

    /// Whether a call waits in the one the portal hangs in.
    pub fn holds_a_call(&self) -> bool {
        !self.desk.lock().held.is_empty()
    }

    /// The portal goes away. The bus knows it when this returns.
    pub fn stop(self) {
        for name in [NAME, KEY_SERVICE] {
            self.connection.release_name(name).expect("released");
        }
        self.connection.close().expect("close");
    }
}
