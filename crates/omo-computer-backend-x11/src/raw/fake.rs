//! A scripted raw event stream: a small keymap, one physical keyboard and one XTEST keyboard.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use super::{KeyMap, Lost, OpenRaw, RawEvent, RawServer};

pub const KEYBOARD: u16 = 7;
pub const XTEST: u16 = 5;
pub const CTRL: u8 = 8;
pub const ALT: u8 = 9;
pub const SHIFT: u8 = 10;
pub const ESCAPE: u8 = 11;
pub const LETTER: u8 = 12;

pub struct Script {
    pub events: VecDeque<RawEvent>,
    pub physical: BTreeMap<u16, Option<bool>>,
    pub keysyms: Vec<u32>,
    pub fronts: VecDeque<Option<u32>>,
    pub now: u32,
    pub lost: bool,
    /// Keys down on physical keyboards before anybody listens.
    pub held: Vec<u8>,
}

#[derive(Clone)]
pub struct FakeRaw(Arc<Mutex<Script>>);

impl FakeRaw {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(Script {
            events: VecDeque::new(),
            physical: BTreeMap::from([(KEYBOARD, Some(true)), (XTEST, Some(false))]),
            keysyms: vec![0xffe3, 0xffe9, 0xffe1, 0xff1b, 0x61],
            fronts: VecDeque::from([None]),
            now: 0,
            lost: false,
            held: Vec::new(),
        })))
    }

    /// Opens a connection that reads this script.
    pub fn opener(&self) -> OpenRaw {
        let raw = self.clone();
        Box::new(move || Ok(Box::new(raw.clone()) as Box<dyn RawServer>))
    }

    pub fn script(&self) -> MutexGuard<'_, Script> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn keys(&self, device: u16, codes: &[u8], down: bool) {
        let mut script = self.script();
        let time = script.now;
        script
            .events
            .extend(codes.iter().map(|&code| RawEvent::Key {
                device,
                code,
                down,
                time,
            }));
    }
}

impl RawServer for FakeRaw {
    fn keymap(&mut self) -> Result<KeyMap, Lost> {
        let keysyms = self.script().keysyms.clone();
        Ok(KeyMap {
            min_keycode: CTRL,
            keysyms_per_keycode: 1,
            keysyms,
        })
    }

    fn held(&mut self) -> Result<Vec<u8>, Lost> {
        Ok(self.script().held.clone())
    }

    fn now(&mut self) -> Result<u32, Lost> {
        let script = self.script();
        if script.lost {
            Err(Lost)
        } else {
            Ok(script.now)
        }
    }

    fn next(&mut self) -> Result<Option<RawEvent>, Lost> {
        Ok(self.script().events.pop_front())
    }

    fn physical(&mut self, device: u16) -> Option<bool> {
        self.script().physical.get(&device).copied().flatten()
    }

    /// The scripted fronts in turn; the last one stays.
    fn front(&mut self) -> Option<u32> {
        let mut script = self.script();
        if script.fronts.len() > 1 {
            script.fronts.pop_front().flatten()
        } else {
            script.fronts.front().copied().flatten()
        }
    }
}
