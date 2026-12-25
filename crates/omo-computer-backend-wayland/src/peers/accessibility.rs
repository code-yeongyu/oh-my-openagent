//! The accessibility bus, found through the session bus as every client finds it, with one
//! application on it. The application is this process.

use std::sync::Arc;

use zbus::blocking::connection::Builder;
use zbus::blocking::Connection;
use zbus::interface;
use zbus::zvariant::OwnedObjectPath;

use super::bus::Bus;
use super::Watched;

const ROOT: &str = "/org/a11y/atspi/accessible/root";
/// `ATSPI_ROLE_FRAME`, `ATSPI_ROLE_TEXT` and `ATSPI_ROLE_APPLICATION`.
const FRAME: u32 = 23;
const TEXT: u32 = 61;
const APPLICATION: u32 = 75;

/// What the application says of its text, and what it was asked for.
#[derive(Default)]
pub struct Text {
    pub count: i32,
    pub asked: Vec<(i32, i32)>,
}

pub struct Accessibility {
    session: Connection,
    bus: Bus,
    application: Connection,
    pub text: Arc<Watched<Text>>,
}

impl Accessibility {
    /// An application with two windows of one title and a text, for clients of `session`.
    pub fn start(session: &Bus) -> Self {
        let bus = Bus::start();
        let text = Arc::new(Watched::default());
        let session = Builder::address(session.address.as_str())
            .and_then(|to| to.serve_at("/org/a11y/bus", Launcher(bus.address.clone())))
            .and_then(|to| to.name("org.a11y.Bus"))
            .and_then(Builder::build)
            .expect("the session bus");
        let application = application(&bus, &text);
        Self {
            session,
            bus,
            application,
            text,
        }
    }

    /// The bus ends with every connection to it, and another one takes its place.
    pub fn restart(&mut self) {
        self.bus = Bus::start();
        self.application = application(&self.bus, &self.text);
        let launcher = self.session.object_server();
        let launcher = launcher.interface::<_, Launcher>("/org/a11y/bus");
        self.bus
            .address
            .clone_into(&mut launcher.expect("served").get_mut().0);
    }

    /// The application's connection on the accessibility bus.
    pub fn name(&self) -> String {
        self.application.unique_name().expect("a name").to_string()
    }
}

fn application(bus: &Bus, text: &Arc<Watched<Text>>) -> Connection {
    let object = |role, name, description, children| Object {
        role,
        name,
        description,
        children,
    };
    let registry = object(APPLICATION, "main", "", &["/app"]);
    let app = object(APPLICATION, "editor", "", &["/one", "/two"]);
    Builder::address(bus.address.as_str())
        .and_then(|to| to.serve_at(ROOT, registry))
        .and_then(|to| to.serve_at("/app", app))
        .and_then(|to| to.serve_at("/one", object(FRAME, "Notes", "first", &[])))
        .and_then(|to| to.serve_at("/two", object(FRAME, "Notes", "second", &[])))
        .and_then(|to| to.serve_at("/text", object(TEXT, "", "", &[])))
        .and_then(|to| to.serve_at("/text", Written(Arc::clone(text))))
        .and_then(|to| to.name("org.a11y.atspi.Registry"))
        .and_then(Builder::build)
        .expect("the accessibility bus")
}

/// Holds the address of the accessibility bus.
struct Launcher(String);

#[interface(name = "org.a11y.Bus")]
impl Launcher {
    fn get_address(&self) -> &str {
        &self.0
    }
}

struct Object {
    role: u32,
    name: &'static str,
    description: &'static str,
    children: &'static [&'static str],
}

#[interface(name = "org.a11y.atspi.Accessible")]
impl Object {
    #[zbus(property)]
    fn name(&self) -> &str {
        self.name
    }

    #[zbus(property)]
    fn description(&self) -> &str {
        self.description
    }

    #[zbus(property)]
    fn child_count(&self) -> i32 {
        i32::try_from(self.children.len()).expect("few")
    }

    fn get_role(&self) -> u32 {
        self.role
    }

    fn get_state(&self) -> Vec<u32> {
        vec![0, 0]
    }

    fn get_interfaces(&self) -> Vec<&str> {
        vec!["org.a11y.atspi.Accessible"]
    }

    fn get_children(
        &self,
        #[zbus(connection)] connection: &zbus::Connection,
    ) -> Vec<(String, OwnedObjectPath)> {
        let own = connection.unique_name().expect("a name").to_string();
        let path = |path: &&str| OwnedObjectPath::try_from(*path).expect("path");
        let children = self.children.iter();
        children.map(|child| (own.clone(), path(child))).collect()
    }
}

struct Written(Arc<Watched<Text>>);

#[interface(name = "org.a11y.atspi.Text")]
impl Written {
    #[zbus(property)]
    fn character_count(&self) -> i32 {
        self.0.lock().count
    }

    /// An `end` of -1 is the end of the text.
    fn get_text(&self, start: i32, end: i32) -> String {
        self.0.change(|text| text.asked.push((start, end)));
        let end = usize::try_from(end).unwrap_or(LONG);
        "a".repeat(end.min(LONG))
    }
}

/// The characters there really are.
const LONG: usize = 100_000;
