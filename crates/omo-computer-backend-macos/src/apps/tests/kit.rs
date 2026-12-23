//! A desktop with the user's application in front. What an application does after it was asked is
//! scripted by time; the desktop itself brings an application forward only as macOS does.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use omo_computer_core::ax::Slice;
use omo_computer_core::listing::Rect;

use crate::apps::menu::Item;
use crate::apps::seam::{AppWindows, AxWindow, Bundle, Desk, Shown};
use crate::apps::{open, Failure, Opened, Request};
use crate::ax::seam::{AxStatus, Element};
use crate::capture::types::CgWindow;

/// The application the user works in, another one of theirs, and the one to open.
pub const USER: u32 = 100;
pub const OTHER: u32 = 200;
pub const APP: u32 = 300;
pub const EDITOR: &str = "com.example.editor";
pub const NEW: Element = 7;

pub type Event = Box<dyn FnOnce(&mut Mac) + Send>;

pub struct Mac {
    pub now: u64,
    pub trusted: bool,
    pub front: Option<u32>,
    pub installed: Vec<Bundle>,
    /// What the folders with the applications hold; `None` when they cannot be read.
    pub shown: Option<Vec<Shown>>,
    pub running: Vec<(u32, String)>,
    pub windows: Option<Vec<CgWindow>>,
    pub listed: BTreeMap<u32, AppWindows>,
    /// How long an application takes to answer, or to be given up on when nobody waits less.
    pub answer_ms: BTreeMap<u32, u64>,
    /// Windows on a Space no display shows, and whether accessibility reaches them by token.
    pub elsewhere: BTreeMap<u32, bool>,
    pub menu: Slice<Vec<Item>>,
    /// What the application does once it is asked: milliseconds later, in order.
    pub then: VecDeque<(u64, Event)>,
    /// What happens while its menus are read.
    pub during_menu: Option<Event>,
    pub launchable: bool,
    pub press_answer: AxStatus,
    /// Whether an activation is accepted, and whether it has an effect.
    pub activation: (bool, bool),
    pub launched: Vec<String>,
    pub pressed: Vec<Element>,
    pub activated: Vec<u32>,
    due: VecDeque<(u64, Event)>,
}

pub fn bundle(id: &str, path: &str) -> Bundle {
    Bundle {
        id: id.to_owned(),
        path: path.to_owned(),
        executable: format!("{path}/Contents/MacOS/main"),
    }
}

pub fn shown(name: &str, path: &str) -> Shown {
    Shown {
        name: name.to_owned(),
        path: path.to_owned(),
    }
}

pub fn item(element: Element, menu: usize, identifier: &str, command: Option<char>) -> Item {
    Item {
        element,
        menu,
        identifier: Some(identifier.to_owned()),
        command,
        enabled: true,
    }
}

impl Mac {
    /// The editor is installed and does not run.
    pub fn idle() -> Self {
        let editor = bundle(EDITOR, "/Applications/Editor.app");
        let mut mac = Self {
            now: 1_000,
            trusted: true,
            front: Some(USER),
            running: vec![(USER, "user".into()), (OTHER, "other".into())],
            shown: Some(vec![shown("Editor", &editor.path)]),
            installed: vec![editor],
            windows: Some(Vec::new()),
            listed: BTreeMap::new(),
            answer_ms: BTreeMap::new(),
            elsewhere: BTreeMap::new(),
            menu: Slice::Read(vec![item(NEW, 1, "newDocument:", Some('N'))]),
            then: VecDeque::new(),
            during_menu: None,
            launchable: true,
            press_answer: AxStatus::Done,
            activation: (true, true),
            launched: Vec::new(),
            pressed: Vec::new(),
            activated: Vec::new(),
            due: VecDeque::new(),
        };
        mac.shows(USER, 1);
        mac
    }

    /// The editor runs without a window.
    pub fn windowless() -> Self {
        let mut mac = Self::idle();
        mac.starts(APP);
        mac
    }

    pub fn starts(&mut self, pid: u32) {
        self.running
            .push((pid, "/Applications/Editor.app/Contents/MacOS/main".into()));
        self.listed.insert(pid, AppWindows::Listed(Vec::new()));
    }

    /// The window server gets a window; accessibility does not know it yet.
    pub fn draws(&mut self, pid: u32, number: u32) {
        let window = CgWindow {
            number,
            pid,
            owner: String::new(),
            title: String::new(),
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: 400.0,
                height: 300.0,
            },
            layer: 0,
            on_screen: true,
        };
        self.windows.get_or_insert_default().insert(0, window);
    }

    pub fn drawn(&mut self, number: u32) -> &mut CgWindow {
        let windows = self.windows.as_mut().expect("a window list");
        windows
            .iter_mut()
            .find(|w| w.number == number)
            .expect("the window")
    }

    /// `AXWindows` of `pid` gets an entry.
    pub fn lists(&mut self, pid: u32, role: &str, number: Option<u32>) {
        let entry = AxWindow {
            role: role.to_owned(),
            number,
        };
        match self.listed.get_mut(&pid) {
            Some(AppWindows::Listed(list)) => list.push(entry),
            _ => {
                self.listed.insert(pid, AppWindows::Listed(vec![entry]));
            }
        }
    }

    pub fn shows(&mut self, pid: u32, number: u32) {
        self.draws(pid, number);
        self.lists(pid, "AXWindow", Some(number));
    }

    pub fn closes(&mut self, number: u32) {
        self.windows
            .get_or_insert_default()
            .retain(|w| w.number != number);
    }

    pub fn after(mut self, ms: u64, event: impl FnOnce(&mut Self) + Send + 'static) -> Self {
        self.then.push_back((ms, Box::new(event)));
        self
    }

    fn asked(&mut self) {
        let now = self.now;
        self.due
            .extend(self.then.drain(..).map(|(ms, event)| (now + ms, event)));
    }

    pub fn open(&mut self, target: &str) -> Result<Opened, Failure> {
        open(
            self,
            Request {
                target,
                admit: &mut |_| Ok(()),
                interrupted: &mut || false,
            },
        )
    }

    /// Nothing was started, pressed or activated.
    pub fn is_untouched(&self) -> bool {
        self.launched.is_empty() && self.pressed.is_empty() && self.activated.is_empty()
    }
}

impl Desk for Mac {
    fn now_ms(&self) -> u64 {
        self.now
    }

    fn pause(&mut self, until_ms: u64) {
        self.now = (self.now + 20).min(until_ms);
        while self.due.front().is_some_and(|(at, _)| *at <= self.now) {
            let (_, event) = self.due.pop_front().expect("a due event");
            event(self);
        }
    }

    fn accessibility_granted(&mut self) -> bool {
        self.trusted
    }

    fn installed(&mut self, id: &str) -> Vec<Bundle> {
        let copies = self.installed.iter().filter(|b| b.id == id);
        copies.cloned().collect()
    }

    fn bundle_at(&mut self, path: &str) -> Option<Bundle> {
        self.installed.iter().find(|b| b.path == path).cloned()
    }

    fn shown(&mut self) -> Option<Vec<Shown>> {
        self.shown.clone()
    }

    fn processes(&mut self, bundle: &Bundle) -> Vec<u32> {
        let running = self.running.iter();
        running
            .filter(|(_, executable)| *executable == bundle.executable)
            .map(|(pid, _)| *pid)
            .collect()
    }

    fn front_pid(&mut self) -> Option<u32> {
        self.front
    }

    fn windows(&mut self) -> Option<Vec<CgWindow>> {
        self.windows.clone()
    }

    fn app_windows(&mut self, pid: u32) -> AppWindows {
        let listed = self.listed.get(&pid).cloned();
        listed.unwrap_or(AppWindows::Unsupported)
    }

    fn answers_itself(&mut self, pid: u32, until_ms: u64) -> Option<bool> {
        let answered = self.now + self.answer_ms.get(&pid).copied().unwrap_or_default();
        self.now = answered.min(until_ms);
        match self.listed.get(&pid)? {
            AppWindows::Listed(list) if answered < until_ms => {
                list.first().map(|w| w.role == "AXApplication")
            }
            AppWindows::Listed(_) | AppWindows::Unsupported | AppWindows::Hung => None,
        }
    }

    fn elsewhere(&mut self, number: u32) -> bool {
        self.elsewhere.contains_key(&number)
    }

    fn reaches_window(&mut self, _pid: u32, number: u32) -> bool {
        self.elsewhere.get(&number) == Some(&true)
    }

    fn menu(&mut self, _pid: u32, _until_ms: u64) -> Slice<Vec<Item>> {
        if let Some(event) = self.during_menu.take() {
            event(self);
        }
        self.menu.clone()
    }

    fn press(&mut self, item: Element) -> AxStatus {
        self.pressed.push(item);
        self.asked();
        self.press_answer
    }

    fn launch(&mut self, bundle: &Bundle) -> bool {
        self.launched.push(bundle.path.clone());
        // An application that runs already is reopened, and macOS brings it forward for that.
        let running: BTreeSet<_> = self.processes(bundle).into_iter().collect();
        if let Some(pid) = running.first() {
            self.front = Some(*pid);
        }
        self.asked();
        self.launchable
    }

    fn bring_forward(&mut self, pid: u32) -> bool {
        self.activated.push(pid);
        let (is_accepted, works) = self.activation;
        if works {
            self.front = Some(pid);
        }
        is_accepted
    }
}
