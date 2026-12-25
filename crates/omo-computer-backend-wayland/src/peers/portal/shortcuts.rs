//! The global shortcuts as KDE does them: an application has one set, under the app id it registered.

use std::collections::HashMap;

use zbus::message::Header;
use zbus::zvariant::{ObjectPath, OwnedObjectPath, Value};
use zbus::{fdo, interface, Connection};

use super::interfaces::{create_session, name, respond, sender, Results};
use super::{get_to, Answer, Options, Shared};

pub struct Registry(pub Shared);

#[interface(name = "org.freedesktop.host.portal.Registry")]
impl Registry {
    async fn register(
        &self,
        app_id: String,
        _options: Options,
        #[zbus(header)] header: Header<'_>,
    ) -> fdo::Result<()> {
        get_to(&self.0, "Register").await;
        let taken = "Connection already associated with an application ID";
        self.0.change(|desk| match desk.script.registry {
            Answer::Absent => Err(fdo::Error::UnknownMethod("no such interface".to_owned())),
            Answer::Yes if desk.apps.insert(sender(&header), app_id).is_none() => Ok(()),
            Answer::Yes | Answer::Error => Err(fdo::Error::Failed(taken.to_owned())),
            _ => Err(fdo::Error::Failed("Can't create registered app".to_owned())),
        })
    }
}

pub struct GlobalShortcuts(pub Shared);

#[interface(name = "org.freedesktop.portal.GlobalShortcuts")]
impl GlobalShortcuts {
    #[zbus(property, name = "version")]
    async fn version(&self) -> fdo::Result<u32> {
        get_to(&self.0, "version").await;
        match self.0.lock().script.stop {
            Answer::Absent => Err(fdo::Error::UnknownInterface("no such portal".to_owned())),
            _ => Ok(1),
        }
    }

    async fn create_session(
        &self,
        options: Options,
        #[zbus(header)] header: Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> fdo::Result<OwnedObjectPath> {
        let nameless = {
            let desk = self.0.lock();
            !desk.apps.contains_key(&sender(&header)) && desk.script.registry != Answer::Absent
        };
        if nameless {
            return Err(fdo::Error::AccessDenied("An app id is required".to_owned()));
        }
        create_session((connection, &header, &options), &self.0, "shortcuts").await
    }

    async fn bind_shortcuts(
        &self,
        session: ObjectPath<'_>,
        shortcuts: Vec<(String, Options)>,
        _parent: String,
        options: Options,
        #[zbus(header)] header: Header<'_>,
        #[zbus(connection)] connection: &Connection,
    ) -> fdo::Result<OwnedObjectPath> {
        let asked: Vec<String> = shortcuts
            .iter()
            .map(|(id, facts)| format!("{id} {}", name(facts, "preferred_trigger")))
            .collect();
        let ids: Vec<String> = shortcuts.into_iter().map(|(id, _)| id).collect();
        let (answer, keys) = self.0.change(|desk| {
            desk.calls
                .push(format!("BindShortcuts {}", asked.join(" ")));
            let (answer, keys) = (desk.script.stop, desk.script.stop_keys);
            if answer == Answer::Yes {
                let works = !keys.is_empty() && !desk.script.taken;
                let heard = ids.iter().filter(|_| works);
                desk.bound = heard.map(|id| (id.clone(), session.to_string())).collect();
                desk.lists.insert(session.to_string(), ids.clone());
            }
            (answer, keys)
        });
        let facts = |id| {
            (
                id,
                HashMap::from([("trigger_description", Value::from(keys))]),
            )
        };
        let listed: Vec<_> = ids.into_iter().map(facts).collect();
        let results = Results::from([("shortcuts", Value::from(listed))]);
        respond((connection, &header, &options), &self.0, answer, results).await
    }
}

/// What really hears the keys on KDE.
pub struct GlobalAccel(pub Shared);

#[interface(name = "org.kde.KGlobalAccel")]
impl GlobalAccel {
    #[zbus(name = "shortcutKeys")]
    fn shortcut_keys(&self, action: Vec<String>) -> Vec<(Vec<i32>,)> {
        let desk = self.0.lock();
        let known = desk.apps.values().any(|app| *app == action[0]);
        match (known, desk.bound.contains_key(&action[1])) {
            (false, _) => Vec::new(),
            (true, false) => vec![(vec![0; 4],)],
            (true, true) => vec![(vec![1, 0, 0, 0],)],
        }
    }
}
