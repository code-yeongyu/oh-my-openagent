//! The live [`Bus`]: one connection to the accessibility bus, opened at the first read. Asking
//! the session bus for it starts the bus, which an engine that never observes should not do.

use std::collections::HashMap;
use std::io::Write as _;
use std::time::{Duration, Instant};

use atspi::Role;
use omo_computer_core::ax::SLICE_MS;
use serde::de::DeserializeOwned;
use serde::Serialize;
use zbus::blocking::connection::Builder;
use zbus::blocking::Connection;
use zbus::zvariant::{DynamicType, OwnedObjectPath, OwnedValue, Type};

use crate::bus::{Bus, BusError, BusResult, Extents, ObjectFacts, ObjectId, States};

const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const ACTION: &str = "org.a11y.atspi.Action";
const COMPONENT: &str = "org.a11y.atspi.Component";
const TEXT: &str = "org.a11y.atspi.Text";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
/// `ATSPI_COORD_TYPE_SCREEN`.
const SCREEN: u32 = 0;
/// Characters of a text one read returns.
const TEXT_LIMIT: i32 = 4_096;
/// Actions past this are not named; no control offers so many.
const ACTION_LIMIT: i32 = 16;
/// Starting the accessibility bus may take longer than one read.
const START: Duration = Duration::from_secs(5);

pub struct LiveBus {
    session_address: String,
    connection: Option<Connection>,
    epoch: Instant,
}

fn bus_error(error: &zbus::Error) -> BusError {
    match error {
        zbus::Error::InputOutput(io) if io.kind() == std::io::ErrorKind::TimedOut => {
            BusError::Timeout
        }
        other => BusError::Failed(other.to_string()),
    }
}

/// The states of an AT-SPI state set, by their fixed bit numbers.
fn states(words: &[u32]) -> States {
    let set = |bit: usize| {
        words
            .get(bit / 32)
            .is_some_and(|word| word & (1 << (bit % 32)) != 0)
    };
    States {
        checked: set(4),
        // GTK 4 says only `sensitive`.
        enabled: set(8) || set(24),
        expandable: set(9),
        expanded: set(10),
        focused: set(12),
        selected: set(23),
        checkable: set(41),
    }
}

impl LiveBus {
    /// A bus reached through the session bus at `session_address`, and through no other: the
    /// default address may belong to a different desktop than the display does.
    #[must_use]
    pub fn new(session_address: String) -> Self {
        Self {
            session_address,
            connection: None,
            epoch: Instant::now(),
        }
    }

    fn open(session_address: &str) -> zbus::Result<Connection> {
        let session = Builder::address(session_address)?
            .method_timeout(START)
            .build()?;
        let reply = session.call_method(
            Some("org.a11y.Bus"),
            "/org/a11y/bus",
            Some("org.a11y.Bus"),
            "GetAddress",
            &(),
        )?;
        let address: String = reply.body().deserialize()?;
        Builder::address(address.as_str())?
            .method_timeout(Duration::from_millis(SLICE_MS))
            .build()
    }

    fn connection(&mut self) -> BusResult<Connection> {
        if let Some(connection) = &self.connection {
            return Ok(connection.clone());
        }
        let connection = Self::open(&self.session_address).map_err(|error| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-atspi: no accessibility bus: {error}"
            );
            BusError::NoBus
        })?;
        self.connection = Some(connection.clone());
        Ok(connection)
    }

    fn call<A, T>(
        &mut self,
        object: &ObjectId,
        interface: &str,
        method: &str,
        arguments: &A,
    ) -> BusResult<T>
    where
        A: Serialize + DynamicType,
        T: DeserializeOwned + Type,
    {
        let reply = self
            .connection()?
            .call_method(
                Some(object.bus.as_str()),
                object.path.as_str(),
                Some(interface),
                method,
                arguments,
            )
            .map_err(|error| bus_error(&error))?;
        reply
            .body()
            .deserialize()
            .map_err(|error| bus_error(&error))
    }

    fn property(
        &mut self,
        object: &ObjectId,
        interface: &str,
        name: &str,
    ) -> BusResult<OwnedValue> {
        self.call(object, PROPERTIES, "Get", &(interface, name))
    }

    /// The Accessible properties, in one call where the toolkit answers it (Qt does not).
    fn accessible(&mut self, object: &ObjectId) -> BusResult<HashMap<String, OwnedValue>> {
        match self.call(object, PROPERTIES, "GetAll", &(ACCESSIBLE,)) {
            Ok(all) => Ok(all),
            Err(BusError::Failed(_)) => {
                let mut all = HashMap::new();
                for name in ["Name", "Description", "ChildCount"] {
                    all.insert(name.to_owned(), self.property(object, ACCESSIBLE, name)?);
                }
                Ok(all)
            }
            Err(error) => Err(error),
        }
    }

    fn actions(&mut self, object: &ObjectId) -> BusResult<Vec<String>> {
        let count = self.property(object, ACTION, "NActions")?;
        let count = i32::try_from(count).unwrap_or(0).min(ACTION_LIMIT);
        // Asked one by one: a batched GetActions aborts applications on at-spi2-atk 2.38.
        (0..count)
            .map(|index| self.call(object, ACTION, "GetName", &(index,)))
            .collect()
    }

    fn objects(&mut self, of: &ObjectId) -> BusResult<Vec<ObjectId>> {
        let children: Vec<(String, OwnedObjectPath)> =
            self.call(of, ACCESSIBLE, "GetChildren", &())?;
        Ok(children
            .into_iter()
            .map(|(bus, path)| ObjectId {
                bus,
                path: path.as_str().to_owned(),
            })
            .filter(|object| !object.bus.is_empty() && !object.path.ends_with("/null"))
            .collect())
    }
}

/// What an object does not offer reads as nothing; one that does not answer stays an error.
fn optional<T>(read: BusResult<T>) -> BusResult<Option<T>> {
    match read {
        Ok(value) => Ok(Some(value)),
        Err(BusError::Failed(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

impl Bus for LiveBus {
    fn now_ms(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    fn applications(&mut self, pid: u32) -> BusResult<Vec<ObjectId>> {
        let registry = ObjectId {
            bus: "org.a11y.atspi.Registry".to_owned(),
            path: "/org/a11y/atspi/accessible/root".to_owned(),
        };
        let daemon = ObjectId {
            bus: "org.freedesktop.DBus".to_owned(),
            path: "/org/freedesktop/DBus".to_owned(),
        };
        let mut owned = Vec::new();
        for application in self.objects(&registry)? {
            let method = "GetConnectionUnixProcessID";
            let owner: BusResult<u32> =
                self.call(&daemon, &daemon.bus, method, &(application.bus.as_str(),));
            if optional(owner)? == Some(pid) {
                owned.push(application);
            }
        }
        Ok(owned)
    }

    fn children(&mut self, object: &ObjectId) -> BusResult<Vec<ObjectId>> {
        self.objects(object)
    }

    fn read(&mut self, object: &ObjectId) -> BusResult<ObjectFacts> {
        let mut properties = self.accessible(object)?;
        let mut text = |name: &str| {
            properties
                .remove(name)
                .and_then(|value| String::try_from(value).ok())
        };
        let (name, description, accessible_id) =
            (text("Name"), text("Description"), text("AccessibleId"));
        let child_count = properties
            .remove("ChildCount")
            .and_then(|value| i32::try_from(value).ok());
        // The number, not GetRoleName: GTK 4.14 answers `application` to that for every object.
        let role: u32 = self.call(object, ACCESSIBLE, "GetRole", &())?;
        let words: Vec<u32> = self.call(object, ACCESSIBLE, "GetState", &())?;
        let interfaces: Vec<String> = self.call(object, ACCESSIBLE, "GetInterfaces", &())?;
        let offers = |interface: &str| interfaces.iter().any(|name| name == interface);
        let extents: Option<(i32, i32, i32, i32)> = if offers(COMPONENT) {
            optional(self.call(object, COMPONENT, "GetExtents", &(SCREEN,)))?
        } else {
            None
        };
        let actions = if offers(ACTION) {
            optional(self.actions(object))?.unwrap_or_default()
        } else {
            Vec::new()
        };
        Ok(ObjectFacts {
            role: Role::try_from(role)
                .map_or_else(|_| String::new(), |role| role.name().to_owned()),
            name,
            description,
            accessible_id,
            states: states(&words),
            extents: extents.map(|(x, y, width, height)| Extents {
                x,
                y,
                width,
                height,
            }),
            has_text: offers(TEXT),
            actions,
            child_count: child_count
                .and_then(|count| u32::try_from(count).ok())
                .unwrap_or(0),
        })
    }

    fn text(&mut self, object: &ObjectId) -> BusResult<String> {
        let count = self.property(object, TEXT, "CharacterCount")?;
        let end = i32::try_from(count).unwrap_or(0).min(TEXT_LIMIT);
        self.call(object, TEXT, "GetText", &(0_i32, end))
    }

    fn act(&mut self, object: &ObjectId, index: i32) -> BusResult<bool> {
        self.call(object, ACTION, "DoAction", &(index,))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_bits_read_from_both_words() {
        let read = states(&[1 << 12 | 1 << 24, 1 << 9]);
        assert!(read.focused && read.enabled && read.checkable);
        assert!(!read.checked && !read.selected);
        assert_eq!(states(&[]), States::default());
    }
}
