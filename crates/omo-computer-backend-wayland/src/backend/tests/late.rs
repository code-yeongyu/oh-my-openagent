//! A portal that takes longer than the engine waits: to start, or to answer.

use super::*;
use crate::peers::portal::Desk;
use crate::portal::shortcuts::STOP;

/// Soon over where nobody answers. On a busy machine an answer may miss it too, and that must cost
/// no more than another try.
const IMPATIENT: Duration = Duration::from_millis(100);

fn impatient(bus: Bus, portal: FakePortal) -> Rig {
    rig_on(bus, portal, true, IMPATIENT)
}

impl Rig {
    fn is_deaf(&mut self) {
        assert_eq!(self.backend.stop_listener().err(), Some(DEAF));
    }

    fn hears_the_chord_in_the_end(&mut self) {
        let backend = &mut self.backend;
        self.stop = Some(in_the_end("an armed chord", || {
            backend.stop_listener().ok()
        }));
        self.portal.press(STOP);
        self.hears("the press", |shared| shared.stop);
    }

    /// The portal hangs in `call` until the engine gave up on it, and then gets on with it. An
    /// engine that gave up before it came to `call` tries again.
    fn is_deaf_while_the_portal_hangs_in(&mut self, call: &'static str) {
        self.portal.hang_in(Some(call));
        in_the_end("the portal holds the call", || {
            self.is_deaf();
            self.portal.holds_a_call().then_some(())
        });
        self.portal.hang_in(None);
    }
}

#[test]
fn a_portal_that_starts_after_the_engine_gave_up_is_armed_at_the_next_try() {
    let mut rig = impatient(Bus::starting(NAME), no_portal());
    rig.is_deaf();
    rig.portal = FakePortal::start(&rig.bus.address, Script::default());
    rig.hears_the_chord_in_the_end();
}

#[test]
fn a_portal_that_never_starts_leaves_every_try_deaf() {
    let mut rig = impatient(Bus::starting(NAME), no_portal());
    for _ in 0..3 {
        rig.is_deaf();
    }
}

#[test]
fn a_portal_that_answers_too_late_is_armed_at_the_next_try() {
    for call in ["Register", "version"] {
        let bus = Bus::start();
        let portal = FakePortal::start(&bus.address, Script::default());
        let mut rig = impatient(bus, portal);
        rig.is_deaf_while_the_portal_hangs_in(call);
        // Nobody waits for the answer any more, but the name was taken.
        let named = |desk: &Desk| !desk.apps.is_empty();
        drop(rig.portal.desk.wait("the name", named));
        rig.hears_the_chord_in_the_end();
    }
}

#[test]
fn a_portal_that_refuses_the_name_too_late_stays_deaf() {
    let script = Script {
        registry: Answer::No,
        ..Script::default()
    };
    let bus = Bus::start();
    let portal = FakePortal::start(&bus.address, script);
    let mut rig = impatient(bus, portal);
    rig.is_deaf_while_the_portal_hangs_in("Register");
    let seat = rig.backend.seat.as_ref().expect("a seat");
    // What it offers is read once it has answered to the name.
    let offers = in_the_end("an answer", || {
        Some(seat.portal().offers()).filter(|offers| offers.screenshot)
    });
    assert!(!offers.shortcuts);
    rig.is_deaf();
    assert_eq!(rig.calls(), Vec::<String>::new());
}
