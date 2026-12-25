//! The key the user always has while a stop path is armed. The compositor listens for it, so it
//! works whatever has the focus.

use std::collections::HashMap;
use std::time::Duration;

use omo_computer_safety::protected::Chord;
use zbus::zvariant::{OwnedValue, Value};

use super::{identity, Failure, Portal, Wait, DIALOG, GLOBAL_SHORTCUTS, QUICK};

pub const STOP: &str = "omo-computer-stop";

/// A shortcut as the portal lists it.
pub type Listed = (String, HashMap<String, OwnedValue>);

/// Whether the stop chord is bound to keys. A compositor may accept a shortcut and give it none.
pub fn has_keys(listed: &[Listed]) -> bool {
    listed.iter().any(|(bound, facts)| {
        let keys = facts.get("trigger_description");
        bound == STOP
            && keys
                .and_then(|keys| keys.downcast_ref::<&str>().ok())
                .is_some_and(|keys| !keys.is_empty())
    })
}

const MODIFIERS: [(&str, &str); 5] = [
    ("ctrl", "CTRL"),
    ("alt", "ALT"),
    ("shift", "SHIFT"),
    ("cmd", "LOGO"),
    ("win", "LOGO"),
];

const KEYS: [(&str, &str); 7] = [
    ("escape", "Escape"),
    ("enter", "Return"),
    ("tab", "Tab"),
    ("space", "space"),
    ("backspace", "BackSpace"),
    ("delete", "Delete"),
    ("pause", "Pause"),
];

/// A stop chord in the portal's spelling. `None` for a chord that cannot be read, a key without
/// a name there, or a key without a modifier, which ordinary typing would press.
pub fn trigger(chord: &str) -> Option<String> {
    let canonical = Chord::parse(chord)?.canonical();
    let (held, key) = canonical.rsplit_once('+')?;
    let find = |table: &[(&str, &'static str)], part: &str| {
        let row = table.iter().find(|(name, _)| *name == part);
        row.map(|(_, spelled)| *spelled)
    };
    let mut parts: Vec<String> = held
        .split('+')
        .map(|part| find(&MODIFIERS, part).map(str::to_owned))
        .collect::<Option<_>>()?;
    let number = key.strip_prefix('f').and_then(|n| n.parse::<u8>().ok());
    parts.push(match (find(&KEYS, key), number, key.as_bytes()) {
        (Some(name), _, _) => name.to_owned(),
        (None, Some(1..=24), _) => key.to_uppercase(),
        (None, None, [byte]) if byte.is_ascii_alphanumeric() => key.to_owned(),
        _ => return None,
    });
    Some(parts.join("+"))
}

impl Portal {
    /// Opens a session with the stop chord, spelled as [`trigger`] does, and answers its path.
    ///
    /// # Errors
    /// The portal, the user or the compositor refused it, or another engine has the chord.
    pub fn bind_stop(&self, trigger: &str) -> Result<String, Failure> {
        identity::take_stop_chord(&self.connection)?;
        self.open_with_stop(trigger).inspect_err(|_| self.unbind())
    }

    fn open_with_stop(&self, trigger: &str) -> Result<String, Failure> {
        let session = self.open_session(GLOBAL_SHORTCUTS, within(QUICK))?;
        let path = session.to_string();
        let facts = HashMap::from([
            ("description", Value::from("Stop the computer agent")),
            ("preferred_trigger", Value::from(trigger.to_owned())),
        ]);
        let body = |token: &str| {
            let options = HashMap::from([("handle_token", Value::from(token.to_owned()))]);
            (session, vec![(STOP, facts)], "", options)
        };
        self.request((GLOBAL_SHORTCUTS, "BindShortcuts"), body, within(DIALOG))?;
        let hears = identity::hears_stop(&self.connection);
        let bound = self.link.update(|shared| {
            shared.chord &= hears;
            shared.chord
        });
        if bound {
            Ok(path)
        } else {
            Err(Failure::Failed(format!("{STOP} was bound to no keys")))
        }
    }

    /// Closes the stop chord's session `path`, unless a newer one took its place.
    pub fn unbind_stop(&self, path: &str) {
        let open = self.link.lock().session.clone();
        if open.is_none_or(|open| open == path) {
            self.unbind();
        }
    }

    /// Gives the stop chord up.
    pub fn unbind(&self) {
        self.close_session();
        identity::give_stop_chord_back(&self.connection);
    }
}

/// For requests that nothing but time makes pointless.
fn within(limit: Duration) -> Wait {
    Wait {
        limit,
        pointless: |_| false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_chord_is_spelled_as_the_portal_reads_it() {
        for (chord, spelled) in [
            ("ctrl+alt+shift+escape", Some("CTRL+ALT+SHIFT+Escape")),
            ("escape+ctrl", Some("CTRL+Escape")),
            ("cmd+f12", Some("LOGO+F12")),
            ("ctrl+a", Some("CTRL+a")),
            ("escape", None),
            ("ctrl+f99", None),
            ("", None),
        ] {
            assert_eq!(trigger(chord).as_deref(), spelled, "{chord}");
        }
    }
}
