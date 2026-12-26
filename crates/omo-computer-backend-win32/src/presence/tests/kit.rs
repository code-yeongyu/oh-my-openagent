//! A scripted desktop for the surface, driven on the real window thread.

use std::collections::{BTreeSet, VecDeque};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::presence::mark::{Colour, Facts, Fault, Monitor, EXCLUDED_FROM_CAPTURE, INERT};
use crate::presence::raise::{Desktop, Event, Stopper};
use crate::presence::surface::Surface;

pub const PATIENCE: Duration = Duration::from_secs(10);
pub const LEFT: Monitor = Monitor {
    left: 0,
    top: 0,
    width: 1920,
    height: 1080,
    dpi: 96,
};
pub const RIGHT: Monitor = Monitor { left: 1920, ..LEFT };
pub const RESIZED: Monitor = Monitor {
    width: 1280,
    height: 720,
    ..LEFT
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Created(Monitor),
    Excluded(Monitor),
    Revealed(Monitor),
    Destroyed(Monitor),
    /// The window thread went back to waiting for events.
    Idle,
}

/// What the scripted OS does, and the marks alive on it.
pub struct Os {
    /// The monitor reads to come; the last one repeats.
    pub reads: VecDeque<Vec<Monitor>>,
    pub refuse_create: Option<Monitor>,
    pub affinity: Option<u32>,
    pub ex_style: u32,
    pub shows: bool,
    /// The colour the last window thread was given.
    pub opened_in: Option<Colour>,
    alive: BTreeSet<Monitor>,
    visible: BTreeSet<Monitor>,
}

#[derive(Clone)]
pub struct Script {
    os: Arc<Mutex<Os>>,
    steps: Sender<Step>,
    colour: Option<Colour>,
    events: Arc<Mutex<Option<Sender<Event>>>>,
    /// Held by a test to keep the window thread from opening or taking a mark down.
    pub gate: Arc<Mutex<()>>,
}

pub struct Bench {
    pub script: Script,
    steps: Receiver<Step>,
}

impl Bench {
    pub fn new(reads: &[&[Monitor]]) -> Self {
        let (steps, seen) = channel();
        let os = Os {
            reads: reads.iter().map(|read| read.to_vec()).collect(),
            refuse_create: None,
            affinity: Some(EXCLUDED_FROM_CAPTURE),
            ex_style: INERT,
            shows: true,
            opened_in: None,
            alive: BTreeSet::new(),
            visible: BTreeSet::new(),
        };
        let script = Script {
            os: Arc::new(Mutex::new(os)),
            steps,
            colour: None,
            events: Arc::default(),
            gate: Arc::default(),
        };
        Self {
            script,
            steps: seen,
        }
    }

    pub fn set(&self, change: impl FnOnce(&mut Os)) {
        change(&mut self.script.os.lock().expect("os"));
    }

    pub fn surface(&self) -> Surface<Fake> {
        Surface::new(self.script.clone(), PATIENCE)
    }

    pub fn displays_change(&self, now: &[Monitor]) {
        self.set(|os| os.reads = VecDeque::from([now.to_vec()]));
        let events = self.script.events.lock().expect("events");
        let events = events.as_ref().expect("the window thread is up");
        events.send(Event::DisplaysChanged).expect("it listens");
    }

    /// The steps up to and including the next `last`.
    pub fn until(&self, last: Step) -> Vec<Step> {
        let mut seen = Vec::new();
        while seen.last() != Some(&last) {
            seen.push(self.steps.recv_timeout(PATIENCE).expect("the next step"));
        }
        seen
    }

    pub fn seen(&self) -> Vec<Step> {
        self.steps.try_iter().collect()
    }

    pub fn alive(&self) -> Vec<Monitor> {
        let os = self.script.os.lock().expect("os");
        os.alive.iter().copied().collect()
    }
}

pub struct Fake {
    script: Script,
    events: Receiver<Event>,
    wake: Sender<Event>,
}

impl Fake {
    fn log(&self, step: Step) {
        let _ = self.script.steps.send(step);
    }
}

impl Stopper for Sender<Event> {
    fn stop(&self) {
        let _ = self.send(Event::Stop);
    }
}

impl Desktop for Fake {
    type Spec = Script;
    type Mark = Monitor;
    type Stopper = Sender<Event>;

    fn paint(script: &mut Script, colour: Colour) {
        script.colour = Some(colour);
    }

    fn open(script: Script) -> Result<Self, Fault> {
        script.os.lock().expect("os").opened_in = script.colour;
        drop(script.gate.lock().expect("gate"));
        let (wake, events) = channel();
        *script.events.lock().expect("events") = Some(wake.clone());
        Ok(Self {
            script,
            events,
            wake,
        })
    }

    fn stopper(&self) -> Self::Stopper {
        self.wake.clone()
    }

    fn monitors(&mut self) -> Result<Vec<Monitor>, Fault> {
        let mut os = self.script.os.lock().expect("os");
        if os.reads.len() > 1 {
            return os.reads.pop_front().ok_or(Fault::Monitors);
        }
        os.reads.front().cloned().ok_or(Fault::Monitors)
    }

    fn create(&mut self, monitor: Monitor) -> Result<Monitor, Fault> {
        let mut os = self.script.os.lock().expect("os");
        if os.refuse_create == Some(monitor) {
            return Err(Fault::Create);
        }
        os.alive.insert(monitor);
        self.log(Step::Created(monitor));
        Ok(monitor)
    }

    fn exclude(&mut self, mark: &Monitor) {
        self.log(Step::Excluded(*mark));
    }

    fn facts(&mut self, mark: &Monitor) -> Facts {
        let os = self.script.os.lock().expect("os");
        Facts {
            affinity: os.affinity,
            ex_style: os.ex_style,
            visible: os.visible.contains(mark),
        }
    }

    fn reveal(&mut self, mark: &Monitor) {
        let mut os = self.script.os.lock().expect("os");
        if os.shows {
            os.visible.insert(*mark);
        }
        self.log(Step::Revealed(*mark));
    }

    fn destroy(&mut self, mark: Monitor) {
        drop(self.script.gate.lock().expect("gate"));
        let mut os = self.script.os.lock().expect("os");
        os.alive.remove(&mark);
        os.visible.remove(&mark);
        self.log(Step::Destroyed(mark));
    }

    fn next_event(&mut self) -> Event {
        self.log(Step::Idle);
        self.events.recv().unwrap_or(Event::Stop)
    }
}
