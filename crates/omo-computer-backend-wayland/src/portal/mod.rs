//! The desktop portal over the session bus the engine was given. Every request is answered by a
//! signal, which one thread reads; only the portal's own connection is listened to.

mod identity;
mod meeting;
mod reader;
pub mod screenshot;
pub mod shortcuts;

use std::collections::HashMap;
use std::io::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use zbus::blocking::connection::Builder;
use zbus::blocking::{Connection, MessageIterator};
use zbus::zvariant::{DynamicType, OwnedObjectPath, OwnedValue, Value};

use self::meeting::Met;
use crate::link::{Link, Results, Shared};

pub const NAME: &str = "org.freedesktop.portal.Desktop";
pub const PATH: &str = "/org/freedesktop/portal/desktop";
pub const GLOBAL_SHORTCUTS: &str = "org.freedesktop.portal.GlobalShortcuts";
pub const SCREENSHOT: &str = "org.freedesktop.portal.Screenshot";
const REQUEST: &str = "org.freedesktop.portal.Request";
const SESSION: &str = "org.freedesktop.portal.Session";
const BUS: &str = "org.freedesktop.DBus";
/// One round trip on the bus.
pub const CALL: Duration = Duration::from_secs(2);
/// An answer that needs nobody.
const QUICK: Duration = Duration::from_secs(5);
/// How long a dialog waits for the user.
const DIALOG: Duration = Duration::from_secs(60);

/// Why a request brought nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The user said no.
    Cancelled,
    Unanswered,
    /// What the request was for ended while it waited.
    Interrupted,
    /// The portal could not do it.
    Failed(String),
}

impl From<zbus::Error> for Failure {
    fn from(error: zbus::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

impl From<zbus::zvariant::Error> for Failure {
    fn from(error: zbus::zvariant::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

/// How long a request may take, and what makes it pointless meanwhile.
#[derive(Clone, Copy)]
pub struct Wait {
    limit: Duration,
    pointless: fn(&Shared) -> bool,
}

pub struct Portal {
    connection: Connection,
    link: Arc<Link>,
    /// How long one round trip may take.
    patience: Duration,
    met: Mutex<Option<Met>>,
    /// This connection's unique name as the portal writes it into object paths.
    sender: String,
    next: AtomicU64,
    reader: Option<JoinHandle<()>>,
}

impl Portal {
    /// Connects to the bus at `address` and to no other: the default one may belong to a
    /// different desktop than the display does. The portal itself is met when it is first needed, and
    /// one round trip to it is given up after `patience`.
    ///
    /// # Errors
    /// There is no bus at the address.
    pub fn connect(address: &str, link: Arc<Link>, patience: Duration) -> zbus::Result<Self> {
        let connection = Builder::address(address)?
            .method_timeout(patience)
            .build()?;
        let bus = zbus::blocking::fdo::DBusProxy::new(&connection)?;
        for rule in [
            format!("type='signal',sender='{NAME}'"),
            format!("type='signal',sender='{BUS}',member='NameOwnerChanged',arg0='{NAME}'"),
        ] {
            bus.add_match_rule(rule.as_str().try_into()?)?;
        }
        let sender = connection
            .unique_name()
            .map(|name| name.trim_start_matches(':').replace('.', "_"))
            .unwrap_or_default();
        let (messages, heard) = (MessageIterator::from(&connection), Arc::clone(&link));
        let reader = std::thread::Builder::new()
            .name("portal".to_owned())
            .spawn(move || reader::read(messages, &heard))?;
        Ok(Self {
            connection,
            link,
            patience,
            met: Mutex::default(),
            sender,
            next: AtomicU64::new(1),
            reader: Some(reader),
        })
    }

    fn token(&self) -> String {
        format!("omo_{}", self.next.fetch_add(1, Ordering::Relaxed))
    }

    /// Runs one request to its answer. `body` is given the token that names the request.
    fn request<B: Serialize + DynamicType>(
        &self,
        (interface, method): (&str, &str),
        body: impl FnOnce(&str) -> B,
        wait: Wait,
    ) -> Result<Results, Failure> {
        let gone = || Failure::Failed("the portal is gone".to_owned());
        let owner = self.met_owner().ok_or_else(gone)?;
        let deadline = Instant::now() + wait.limit;
        let token = self.token();
        let path = format!("{PATH}/request/{}/{token}", self.sender);
        // Expected before it is made: the answer may come before the call returns.
        self.link
            .update(|shared| shared.requests.insert(path.clone(), None));
        // Sent to the portal that was met: another one would not know who asks.
        let to = Some(owner.as_str());
        let sent = self
            .connection
            .call_method(to, PATH, Some(interface), method, &body(&token));
        let answer = sent.map(|_| {
            self.link.wait(deadline, |shared| {
                if let Some(Some(_)) = shared.requests.get(&path) {
                    return shared.requests.remove(&path).flatten().map(Ok);
                }
                if shared.portal() != to {
                    return Some(Err(gone()));
                }
                (wait.pointless)(shared).then_some(Err(Failure::Interrupted))
            })
        });
        self.link.update(|shared| shared.requests.remove(&path));
        match answer? {
            Some(Ok((0, results))) => Ok(results),
            Some(Ok((1, _))) => Err(Failure::Cancelled),
            Some(Ok((code, _))) => Err(Failure::Failed(format!("{method} answered {code}"))),
            // The dialog must not stay on the user's screen for a call that gave up.
            Some(Err(ended)) => {
                self.close_object(&path, REQUEST);
                Err(ended)
            }
            None => {
                self.close_object(&path, REQUEST);
                Err(Failure::Unanswered)
            }
        }
    }

    /// Opens a session of `interface`, known by its path before the portal answers so that its
    /// end cannot be missed.
    fn open_session(&self, interface: &str, wait: Wait) -> Result<OwnedObjectPath, Failure> {
        let name = self.token();
        let path = format!("{PATH}/session/{}/{name}", self.sender);
        self.link
            .update(|shared| shared.session = Some(path.clone()));
        let body = |token: &str| {
            HashMap::from([
                ("handle_token", Value::from(token.to_owned())),
                ("session_handle_token", Value::from(name.clone())),
            ])
        };
        let results = self.request((interface, "CreateSession"), body, wait)?;
        let handle = results.get("session_handle").map(text);
        if handle.flatten().as_deref() == Some(path.as_str()) {
            Ok(OwnedObjectPath::try_from(path)?)
        } else {
            Err(Failure::Failed("the session has another path".to_owned()))
        }
    }

    /// Closes the session, if there is one. The stop chord ends with it.
    pub fn close_session(&self) {
        if let Some(path) = self.link.update(Shared::forget_session) {
            self.close_object(&path, SESSION);
        }
    }

    fn close_object(&self, path: &str, interface: &str) {
        let Some(owner) = self.link.lock().portal().map(str::to_owned) else {
            return;
        };
        let to = Some(owner.as_str());
        let closed = self
            .connection
            .call_method(to, path, Some(interface), "Close", &());
        if let Err(error) = closed {
            // Gone already, or never made: there is nothing left to close either way.
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: close {path}: {error}"
            );
        }
    }
}

impl Drop for Portal {
    fn drop(&mut self) {
        self.close_session();
        if let Err(error) = self.connection.clone().close() {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: portal connection: {error}"
            );
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

/// A string or an object path; portals answer either for a handle.
fn text(value: &OwnedValue) -> Option<String> {
    match &**value {
        Value::Str(text) => Some(text.to_string()),
        Value::ObjectPath(path) => Some(path.to_string()),
        _ => None,
    }
}
