//! The surface over a scripted desktop, on the real window thread.

mod kit;

use std::time::Duration;

use omo_computer_core::backend::{Presence, PRESENCE_UNAVAILABLE};

use super::mark::{prove, Colour, Facts, Fault, Monitor, EXCLUDED_FROM_CAPTURE, INERT};
use super::surface::Surface;
use kit::{Bench, Fake, Os, Step, LEFT, RESIZED, RIGHT};

const CLICK_THROUGH: u32 = 0x20;

fn revealed(steps: &[Step]) -> bool {
    steps.iter().any(|step| matches!(step, Step::Revealed(_)))
}

#[test]
fn a_mark_is_proven_only_with_every_style_and_the_capture_exclusion() {
    let good = Facts {
        affinity: Some(EXCLUDED_FROM_CAPTURE),
        ex_style: INERT | 0x100,
        visible: false,
    };
    assert_eq!(prove(good), Ok(()));
    for affinity in [None, Some(0), Some(1)] {
        let facts = Facts { affinity, ..good };
        assert_eq!(prove(facts), Err(Fault::Captured { affinity }));
    }
    for bit in (0..32).map(|n| 1_u32 << n).filter(|bit| INERT & bit != 0) {
        let facts = Facts {
            ex_style: INERT & !bit,
            ..good
        };
        assert_eq!(prove(facts), Err(Fault::NotInert { missing: bit }));
    }
}

#[test]
fn the_border_scales_with_the_monitor_and_never_thins() {
    for (dpi, border) in [(96, 4), (120, 5), (144, 6), (192, 8), (0, 4)] {
        assert_eq!(Monitor { dpi, ..LEFT }.border(), border, "{dpi} dpi");
    }
}

#[test]
fn every_monitor_gets_a_mark_that_is_excluded_before_anything_is_revealed() {
    let bench = Bench::new(&[&[LEFT, RIGHT]]);
    let mut surface = bench.surface();
    assert_eq!(surface.raise(), Ok(()));
    assert_eq!(
        bench.until(Step::Idle),
        [
            Step::Created(LEFT),
            Step::Excluded(LEFT),
            Step::Created(RIGHT),
            Step::Excluded(RIGHT),
            Step::Revealed(LEFT),
            Step::Revealed(RIGHT),
            Step::Idle,
        ]
    );
}

#[test]
fn an_unproven_mark_is_never_revealed_and_nothing_is_left() {
    let captured = Fault::Captured { affinity: Some(0) };
    let blocking = Fault::NotInert {
        missing: CLICK_THROUGH,
    };
    type Break = fn(&mut Os);
    let cases: [(Break, Fault); 2] = [
        (|os| os.affinity = Some(0), captured),
        (|os| os.ex_style = INERT & !CLICK_THROUGH, blocking),
    ];
    for (break_os, fault) in cases {
        let bench = Bench::new(&[&[LEFT, RIGHT]]);
        bench.set(break_os);
        assert_eq!(bench.surface().raise(), Err(fault));
        assert!(!revealed(&bench.seen()), "{fault:?}");
        assert_eq!(bench.alive(), []);
    }
}

#[test]
fn a_failure_part_way_takes_the_earlier_marks_down() {
    let bench = Bench::new(&[&[LEFT, RIGHT]]);
    bench.set(|os| os.refuse_create = Some(RIGHT));
    assert_eq!(bench.surface().raise(), Err(Fault::Create));
    assert!(bench.seen().contains(&Step::Destroyed(LEFT)));
    assert_eq!(bench.alive(), []);

    let bench = Bench::new(&[&[LEFT, RIGHT]]);
    bench.set(|os| os.shows = false);
    assert_eq!(bench.surface().raise(), Err(Fault::NotVisible));
    assert_eq!(bench.alive(), []);

    assert_eq!(Bench::new(&[&[]]).surface().raise(), Err(Fault::NoMonitor));
}

#[test]
fn a_display_change_before_the_first_mark_could_hear_it_is_not_missed() {
    let bench = Bench::new(&[&[LEFT], &[RESIZED]]);
    let mut surface = bench.surface();
    assert_eq!(surface.raise(), Ok(()));
    let steps = bench.until(Step::Idle);
    assert!(!steps.contains(&Step::Revealed(LEFT)), "{steps:?}");
    assert_eq!(bench.alive(), [RESIZED]);

    let bench = Bench::new(&[&[LEFT], &[RESIZED], &[LEFT], &[RESIZED]]);
    assert_eq!(bench.surface().raise(), Err(Fault::Unsettled));
    assert_eq!(bench.alive(), []);
}

#[test]
fn a_live_surface_follows_the_monitors_without_a_gap() {
    let bench = Bench::new(&[&[LEFT]]);
    let mut surface = bench.surface();
    assert_eq!(surface.raise(), Ok(()));
    bench.until(Step::Idle);

    bench.displays_change(&[LEFT]);
    assert_eq!(bench.until(Step::Idle), [Step::Idle], "nothing moved");

    bench.displays_change(&[RESIZED]);
    assert_eq!(
        bench.until(Step::Idle),
        [
            Step::Created(RESIZED),
            Step::Excluded(RESIZED),
            Step::Revealed(RESIZED),
            Step::Destroyed(LEFT),
            Step::Idle,
        ]
    );
}

#[test]
fn a_surface_that_cannot_follow_the_monitors_goes_and_the_next_raise_restores_it() {
    let bench = Bench::new(&[&[LEFT]]);
    let mut surface = bench.surface();
    assert_eq!(surface.raise(), Ok(()));
    bench.set(|os| os.refuse_create = Some(RESIZED));
    bench.displays_change(&[RESIZED]);
    bench.until(Step::Destroyed(LEFT));
    assert_eq!(bench.alive(), []);

    bench.set(|os| os.refuse_create = None);
    assert_eq!(surface.raise(), Ok(()));
    assert_eq!(bench.alive(), [RESIZED]);
}

#[test]
fn raising_twice_keeps_the_marks_and_lowering_waits_until_they_are_gone() {
    let bench = Bench::new(&[&[LEFT, RIGHT]]);
    let mut surface = bench.surface();
    assert_eq!(surface.lower(), Ok(()), "nothing to take down");
    assert_eq!(surface.raise(), Ok(()));
    bench.until(Step::Idle);
    assert_eq!(surface.raise(), Ok(()));
    assert_eq!(bench.seen(), []);
    assert_eq!(surface.lower(), Ok(()));
    assert_eq!(bench.alive(), []);
    assert_eq!(surface.raise(), Ok(()));
    assert_eq!(bench.alive(), [LEFT, RIGHT]);
    drop(surface);
    assert_eq!(bench.alive(), []);
}

#[test]
fn a_raise_that_ran_out_of_patience_leaves_no_mark_behind() {
    let bench = Bench::new(&[&[LEFT]]);
    let held = bench.script.gate.lock().expect("gate");
    let mut surface = Surface::<Fake>::new(bench.script.clone(), Duration::ZERO);
    assert_eq!(surface.raise(), Err(Fault::Timeout));
    drop(held);
    let steps = bench.until(Step::Destroyed(LEFT));
    assert!(!steps.contains(&Step::Idle), "{steps:?}");
    assert_eq!(bench.alive(), []);
}

#[test]
fn lowering_that_ran_out_of_patience_can_be_waited_for_again() {
    let bench = Bench::new(&[&[LEFT]]);
    let mut surface = Surface::<Fake>::new(bench.script.clone(), Duration::from_secs(2));
    assert_eq!(surface.raise(), Ok(()));
    let held = bench.script.gate.lock().expect("gate");
    assert_eq!(surface.lower(), Err(Fault::Timeout));
    assert_eq!(bench.alive(), [LEFT]);
    drop(held);
    assert_eq!(surface.lower(), Ok(()));
    assert_eq!(bench.alive(), []);
}

#[test]
fn the_session_reads_every_fault_as_no_presence_surface() {
    let bench = Bench::new(&[&[LEFT]]);
    bench.set(|os| os.affinity = None);
    let mut presence: Box<dyn Presence> = Box::new(bench.surface());
    assert_eq!(presence.show(), Err(PRESENCE_UNAVAILABLE));
    bench.set(|os| os.affinity = Some(EXCLUDED_FROM_CAPTURE));
    assert_eq!(presence.show(), Ok(()));
    assert_eq!(bench.alive(), [LEFT]);
    assert_eq!(presence.hide(), Ok(()));
    assert_eq!(bench.alive(), []);
}

#[test]
fn the_session_colours_the_surface_and_hears_when_it_is_gone() {
    let bench = Bench::new(&[&[LEFT]]);
    let colour = Colour::parse("#009689").expect("a colour");
    let mut presence: Box<dyn Presence> = Box::new(bench.surface());
    presence.set_colour(colour);
    assert!(!presence.is_up(), "nothing is shown yet");
    presence.show().expect("shown");
    assert!(presence.is_up());
    bench.set(|os| assert_eq!(os.opened_in, Some(colour)));
    bench.until(Step::Idle);
    bench.set(|os| os.refuse_create = Some(RESIZED));
    bench.displays_change(&[RESIZED]);
    bench.until(Step::Destroyed(LEFT));
    assert!(!presence.is_up(), "it could not follow the monitors");
    bench.set(|os| os.refuse_create = None);
    presence.show().expect("shown again");
    assert!(presence.is_up());
}
