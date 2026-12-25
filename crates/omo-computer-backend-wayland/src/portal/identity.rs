//! Who the engine is to the desktop. A portal that shares shortcuts out by application gives none
//! to a program without an app id, and every engine of one user has the same one.

use std::collections::HashMap;
use std::io::Write as _;

use zbus::blocking::fdo::DBusProxy;
use zbus::blocking::Connection;
use zbus::fdo::RequestNameFlags;
use zbus::zvariant::Value;

use super::shortcuts::STOP;
use super::{Failure, PATH};

/// The name of the desktop file in `packaging/`, which has to be installed for the portal to accept it.
const APP_ID: &str = "ai.omo.computer";
const KEY_SERVICE: &str = "org.kde.kglobalaccel";
const REGISTRY: &str = "org.freedesktop.host.portal.Registry";
/// Held on the session bus by the one engine whose stop chord is armed.
const STOP_CHORD: &str = "ai.omo.computer.StopChord";

/// Whether one portal took the engine's app id for this connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppId {
    Untold,
    /// It was told and has not answered: it may take the name at any time.
    Unanswered,
    /// An older portal has no registry and asks for no name; that counts too.
    Taken,
    Refused,
}

/// What a portal says to a second name for one connection.
const HAS_ONE: &str = "already associated with an application ID";

/// Names this connection to the portal behind `owner`, which accepts that only before any other
/// request and only once. After a name that went unanswered, being told that there is one already
/// is the answer to it.
pub fn register(connection: &Connection, owner: &str, before: AppId) -> AppId {
    if matches!(before, AppId::Taken | AppId::Refused) {
        return before;
    }
    let body = (APP_ID, HashMap::<&str, Value>::new());
    let reply = connection.call_method(Some(owner), PATH, Some(REGISTRY), "Register", &body);
    let (error, detail) = match reply {
        Ok(_) => return AppId::Taken,
        // The bus answers itself when the portal ended without a word.
        Err(zbus::Error::MethodError(error, detail, reply))
            if reply.header().sender().is_some_and(|from| from == owner) =>
        {
            (error, detail.unwrap_or_default())
        }
        Err(error) => {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: the portal took no app id yet: {error}"
            );
            return AppId::Unanswered;
        }
    };
    let nameless = matches!(
        error.as_str(),
        "org.freedesktop.DBus.Error.UnknownMethod" | "org.freedesktop.DBus.Error.UnknownInterface"
    );
    if nameless || (before == AppId::Unanswered && detail.contains(HAS_ONE)) {
        return AppId::Taken;
    }
    let _ = writeln!(
        std::io::stderr(),
        "omo-computer-backend-wayland: no app id: {error}: {detail}"
    );
    AppId::Refused
}

/// Makes this the one engine with a stop chord. KDE has one set of shortcuts for an app id and tells
/// nobody when it changes: a second engine that arms or ends would silence the first.
///
/// # Errors
/// Another engine has it.
pub fn take_stop_chord(connection: &Connection) -> Result<(), Failure> {
    connection.request_name_with_flags(STOP_CHORD, RequestNameFlags::DoNotQueue.into())?;
    Ok(())
}

pub fn give_stop_chord_back(connection: &Connection) {
    if let Err(error) = connection.release_name(STOP_CHORD) {
        let _ = writeln!(
            std::io::stderr(),
            "omo-computer-backend-wayland: release {STOP_CHORD}: {error}"
        );
    }
}

/// Whether the stop chord really has keys. KDE's portal lists the keys that were asked for even
/// when another application has them; its key service knows better. Elsewhere the list stands.
pub fn hears_stop(connection: &Connection) -> bool {
    match kde_keys(connection) {
        Ok(keys) => keys.is_none_or(|keys| keys.iter().any(|(keys,)| keys.iter().any(|&k| k != 0))),
        Err(error) => {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: the keys of {STOP}: {error}"
            );
            false
        }
    }
}

/// The key sequences KDE has for the stop chord; `None` on a desktop without its key service.
fn kde_keys(connection: &Connection) -> zbus::Result<Option<Vec<(Vec<i32>,)>>> {
    // Asked for first, because a call would start the service on a desktop that only has it installed.
    if !DBusProxy::new(connection)?.name_has_owner(KEY_SERVICE.try_into()?)? {
        return Ok(None);
    }
    let action = vec![APP_ID, STOP, "", ""];
    let reply = connection.call_method(
        Some(KEY_SERVICE),
        "/kglobalaccel",
        Some("org.kde.KGlobalAccel"),
        "shortcutKeys",
        &(action,),
    )?;
    Ok(Some(reply.body().deserialize()?))
}
