//! Runs of `specs/tla/computer-win32-foreground-lease.tla.ts` on the real lease, action by action.
//!
//! `replay.txt` holds the action lists the checker gave, among them counterexamples of planted faults,
//! and what the model as it is says after each action: the window in front, the current desktop, the
//! pointer, and whether the button is down. A call of the lease is several actions, so the desktop
//! takes them off the list as the lease reads and changes it, and what the user and the shell do in
//! between happens there too.

mod stage;

use omo_computer_core::backend::foreground::Origin;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;

use super::kit::{point, tagged, TAG, TARGET};
use crate::foreground::input::Packet;
use crate::foreground::lease::Lease;
use stage::Stage;

const RUNS: &str = include_str!("replay.txt");

/// What the session asks to have back: whatever is still as the lease left it.
fn wanted(original: &Origin, observed: &Origin, aimed: Option<(f64, f64)>) -> Origin {
    let mut desired = observed.clone();
    if observed.front_window == Some(TARGET.id()) {
        desired.front_window.clone_from(&original.front_window);
        desired.key_pid = original.key_pid;
        desired.spaces.clone_from(&original.spaces);
    }
    if observed.pointer == aimed.map(|(x, y)| point(x, y)) {
        desired.pointer = original.pointer;
    }
    desired
}

fn replay(stage: &mut Stage) {
    let mut lease = Lease::default();
    lease.set_tag(TAG);
    let original = lease.origin(&mut stage.fake).expect("the origin");
    let mut aimed = None;
    loop {
        stage.others_act();
        let Some(action) = stage.next().map(str::to_owned) else {
            return;
        };
        let button = |down| {
            tagged(InputEvent::Button {
                button: Button::Left,
                down,
            })
        };
        match action.as_str() {
            "begin" => {
                stage.did("begin");
                let entry = lease.enter(stage, &TARGET.id());
                stage.others_act();
                if stage.next().is_some() {
                    entry.expect("the list goes on in the target");
                }
            }
            "verify" => {
                lease.origin(&mut stage.fake).expect("the visit");
            }
            "aim" => {
                aimed = Some((300.0, 200.0));
                let to = tagged(InputEvent::PointerMove(point(300.0, 200.0)));
                lease.post(stage, &to).expect("moves");
            }
            "press" => {
                lease.post(stage, &button(true)).expect("presses");
            }
            "letGo" => {
                lease.post(stage, &button(false)).expect("lets go");
            }
            "end" => {
                stage.did("end");
                stage.begin_attempt();
                stage.others_act();
                if !stage.is_down {
                    stage.did("release");
                }
                let observed = lease.origin(&mut stage.fake).expect("the visit");
                let desired = wanted(&original, &observed, aimed);
                lease.restore(stage, &observed, &desired).expect("restores");
            }
            other => panic!("{}: nobody did {other}", stage.name),
        }
        stage.did(&action);
    }
}

#[test]
fn the_lease_does_what_its_model_does() {
    let mut runs = 0;
    for run in RUNS.split("# ").skip(1) {
        let (name, steps) = run.split_once('\n').expect("a name");
        let mut stage = Stage::new(name, steps);
        replay(&mut stage);
        // The others stop where a planted fault shows, in the middle of a call.
        if name.starts_with("checked") {
            let count = |action| {
                steps
                    .lines()
                    .filter(|line| line.starts_with(action))
                    .count()
            };
            let packets = stage.fake.packets();
            let claims = packets.iter().filter(|packet| **packet == Packet::Blank);
            assert_eq!(claims.count(), count("claim "), "{name}");
            assert_eq!(stage.fake.activations.len(), count("activate "), "{name}");
        }
        runs += 1;
    }
    assert!(runs > 0, "nothing was replayed");
}
