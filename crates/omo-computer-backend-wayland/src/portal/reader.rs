//! The one thread that reads what the portal says.

use std::io::Write as _;

use zbus::blocking::MessageIterator;
use zbus::message::Type;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};
use zbus::Message;

use super::shortcuts::{has_keys, Listed, STOP};
use super::{BUS, GLOBAL_SHORTCUTS, NAME, REQUEST, SESSION};
use crate::link::{Link, Results, Shared};

/// Reads until the connection closes; nothing the portal gave outlives it.
pub fn read(messages: MessageIterator, link: &Link) {
    for message in messages {
        let Ok(message) = message else { break };
        if message.message_type() == Type::Signal {
            link.update(|shared| {
                if signal(&message, shared).is_err() {
                    let _ = writeln!(
                        std::io::stderr(),
                        "omo-computer-backend-wayland: unreadable signal {message}"
                    );
                }
            });
        }
    }
    link.update(|shared| shared.portal_is_now(None));
}

fn signal(message: &Message, shared: &mut Shared) -> zbus::Result<()> {
    let header = message.header();
    let from = header.sender().map(|name| name.as_str());
    let member = (
        header.interface().map_or("", |name| name.as_str()),
        header.member().map_or("", |name| name.as_str()),
    );
    if from == Some(BUS) {
        if member.1 == "NameOwnerChanged" {
            let (name, _, owner): (String, String, String) = message.body().deserialize()?;
            if name == NAME {
                shared.portal_is_now(Some(owner.as_str()).filter(|owner| !owner.is_empty()));
            }
        }
        return Ok(());
    }
    // Any program on the bus can send a signal that looks like the portal's.
    if from.is_none() || from != shared.portal() {
        return Ok(());
    }
    let path = header.path().map_or("", |path| path.as_str());
    let ours = |shared: &Shared, path: &str| shared.session.as_deref() == Some(path);
    match member {
        (REQUEST, "Response") => {
            if let Some(answer) = shared.requests.get_mut(path) {
                let (code, results) = message.body().deserialize::<(u32, Results)>()?;
                let listed = results.get("shortcuts").map(OwnedValue::try_clone);
                *answer = Some((code, results));
                // Taken in here, in the order the desktop said it, and not by whoever asked.
                if let Some(listed) = listed.transpose()? {
                    shared.chord = has_keys(&Vec::<Listed>::try_from(listed)?);
                }
            }
        }
        (SESSION, "Closed") if ours(shared, path) => {
            shared.forget_session();
        }
        (GLOBAL_SHORTCUTS, "Activated") => {
            let (session, id, _, _): (OwnedObjectPath, String, u64, Results) =
                message.body().deserialize()?;
            shared.stop |= ours(shared, session.as_str()) && id == STOP;
        }
        (GLOBAL_SHORTCUTS, "ShortcutsChanged") => {
            let (session, now): (OwnedObjectPath, Vec<Listed>) = message.body().deserialize()?;
            if ours(shared, session.as_str()) {
                shared.chord = has_keys(&now);
            }
        }
        _ => {}
    }
    Ok(())
}
