//! Which applications report their focus changes. A registration that fails can take its whole wait,
//! so within one stroke it is tried once.

use std::collections::BTreeSet;

#[derive(Debug, Default)]
pub struct Subscriptions {
    kept: BTreeSet<u32>,
    /// Failed in this stroke.
    failed: BTreeSet<u32>,
}

impl Subscriptions {
    /// Registers `pid` with `register`, unless it is registered or failed before in this stroke.
    pub fn want(&mut self, pid: u32, register: impl FnOnce(u32) -> bool) {
        if self.kept.contains(&pid) || self.failed.contains(&pid) {
            return;
        }
        let answered = if register(pid) {
            &mut self.kept
        } else {
            &mut self.failed
        };
        answered.insert(pid);
    }

    /// The next stroke tries a failed application again.
    pub fn stroke_ended(&mut self) {
        self.failed.clear();
    }
}
