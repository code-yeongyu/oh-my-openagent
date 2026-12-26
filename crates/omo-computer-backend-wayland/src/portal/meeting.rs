//! Which process is behind the portal's name, and what it knows of this engine. Each step may go
//! unanswered. What was learned by then is kept, and the next call goes on from there.

use std::io::Write as _;
use std::sync::{MutexGuard, PoisonError};
use std::time::Instant;

use zbus::blocking::Connection;
use zbus::zvariant::OwnedValue;

use super::identity::{self, AppId};
use super::{Portal, BUS, GLOBAL_SHORTCUTS, NAME, PATH, SCREENSHOT};

/// What this desktop's portal offers, read without opening a dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Offers {
    pub shortcuts: bool,
    pub screenshot: bool,
}

/// One process behind the portal's name. The next one knows nothing of this engine.
pub(super) struct Met {
    /// Its own connection. The bus gives such a name to nobody else later.
    owner: String,
    app_id: AppId,
    /// `None` until it has said so and its signals count.
    offers: Option<Offers>,
}

impl Portal {
    fn met(&self) -> MutexGuard<'_, Option<Met>> {
        self.met.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The connection of the portal that was met, for requests to it and to no later one.
    pub(super) fn met_owner(&self) -> Option<String> {
        let met = self.met();
        let met = met.as_ref().filter(|met| met.offers.is_some())?;
        Some(met.owner.clone())
    }

    /// What the portal offers now, and nothing while it is still starting or does not answer.
    /// After its process ended this starts another one and introduces the engine to it.
    pub fn offers(&self) -> Offers {
        let mut met = self.met();
        let Some(owner) = self.owner_now().or_else(|| self.start()) else {
            return Offers::default();
        };
        let met = match &mut *met {
            Some(met) if met.owner == owner => met,
            other => other.insert(Met {
                owner,
                app_id: AppId::Untold,
                offers: None,
            }),
        };
        if met.offers.is_none() {
            met.offers = self.meet(met);
        }
        met.offers.unwrap_or_default()
    }

    fn owner_now(&self) -> Option<String> {
        let reply = self.ask_bus("GetNameOwner", &(NAME,));
        reply.ok()?.body().deserialize().ok()
    }

    /// Has the bus start the portal, and answers its connection. `None` on a desktop without a
    /// portal and while one is starting. Nothing is sent to the portal itself: the bus would keep
    /// that and hand it over long after this gave up.
    fn start(&self) -> Option<String> {
        if let Err(error) = self.ask_bus("StartServiceByName", &(NAME, 0_u32)) {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: no portal: {error}"
            );
            return None;
        }
        self.owner_now()
    }

    fn ask_bus<B>(&self, method: &str, body: &B) -> zbus::Result<zbus::Message>
    where
        B: serde::Serialize + zbus::zvariant::DynamicType,
    {
        let path = "/org/freedesktop/DBus";
        self.connection
            .call_method(Some(BUS), path, Some(BUS), method, body)
    }

    fn meet(&self, met: &mut Met) -> Option<Offers> {
        met.app_id = identity::register(&self.connection, &met.owner, met.app_id);
        let named = match met.app_id {
            AppId::Untold | AppId::Unanswered => return None,
            AppId::Taken => true,
            AppId::Refused => false,
        };
        let mut offers = Offers::read(&self.connection, &met.owner)?;
        offers.shortcuts &= named;
        // From here on its signals count, and those of the one before it do not.
        let deadline = Instant::now() + self.patience;
        self.link.wait(deadline, |shared| {
            shared.answered_by(&met.owner);
            (shared.portal() == Some(met.owner.as_str())).then_some(offers)
        })
    }
}

impl Offers {
    /// `None` when the portal did not answer, which is not the same as offering nothing.
    fn read(connection: &Connection, owner: &str) -> Option<Self> {
        let offered = |interface: &str| {
            let properties = Some("org.freedesktop.DBus.Properties");
            let property = (interface, "version");
            match connection.call_method(Some(owner), PATH, properties, "Get", &property) {
                Ok(reply) => {
                    let value = reply.body().deserialize::<OwnedValue>().ok();
                    let version = value.and_then(|value| u32::try_from(value).ok());
                    Some(version.is_some_and(|version| version >= 1))
                }
                Err(zbus::Error::MethodError(..)) => Some(false),
                Err(_) => None,
            }
        };
        Some(Self {
            shortcuts: offered(GLOBAL_SHORTCUTS)?,
            screenshot: offered(SCREENSHOT)?,
        })
    }
}
