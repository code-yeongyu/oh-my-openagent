//! What macOS counts as a hardware click, and how long an entry and its return take.

use std::time::{Duration, Instant};

use omo_computer_core::backend::foreground::Foreground;

use super::cases::{ask, not_run, row};
use super::entry_cases::{lease, Scene};
use super::post::{self, LEFT_DOWN};
use super::windows::{desk, user_in_front, wall_ms};

/// Whether macOS counts a click as the hardware's: `posted`, or one a person makes the way `by` says.
pub fn run(by: &str, seconds: &str, scene: &[&str]) -> Result<(), String> {
    let scene = Scene::read(scene)?;
    let within = Duration::from_secs(seconds.parse().map_err(|_| "how long?")?);
    let case = format!("click-age-{by}");
    let began = wall_ms();
    match by {
        "posted" => post::click_here(scene.at)?,
        "mouse" => ask(
            "click the window titled CLICK HERE once with a real mouse at this Mac",
            within,
        ),
        "vnc" => ask(
            "click the window titled CLICK HERE once through Screen Sharing (VNC)",
            within,
        ),
        _ => return Err("posted, mouse or vnc".into()),
    }
    let Some((window, at)) = scene.events.next_click(began, within)? else {
        not_run(&case, "no click reached the window in time");
        return Ok(());
    };
    let age = post::hardware_age_ms(LEFT_DOWN);
    let since = wall_ms() - at;
    // The window hears of a click a little after the hardware did.
    let counts = age <= since + 100.0;
    row(
        &case,
        &Ok(format!(
            "counts_as_hardware={counts} age_ms={age:.0} since_ms={since:.0} window={window}"
        )),
    );
    Ok(())
}

/// How long an entry and its return take, once per line.
pub fn times(count: &str, scene: &[&str]) -> Result<(), String> {
    let scene = Scene::read(scene)?;
    let mut desk = desk()?;
    for _ in 0..count.parse::<u32>().map_err(|_| "how often?")? {
        user_in_front(&mut desk, scene.user)?;
        let mut lease = lease()?;
        let origin = lease.origin().map_err(|refusal| format!("{refusal:?}"))?;
        let started = Instant::now();
        lease
            .enter(&scene.target)
            .map_err(|refusal| format!("{refusal:?}"))?;
        let entered = started.elapsed().as_secs_f64() * 1_000.0;
        let observed = lease.origin().map_err(|refusal| format!("{refusal:?}"))?;
        let started = Instant::now();
        let after = lease
            .restore(&observed, &origin)
            .map_err(|refusal| format!("{refusal:?}"))?;
        let restored = started.elapsed().as_secs_f64() * 1_000.0;
        if after.front_window != origin.front_window {
            return Err(format!("the user's window did not come back: {after:?}"));
        }
        println!("BENCH\tenter_ms\t{entered:.1}");
        println!("BENCH\trestore_ms\t{restored:.1}");
    }
    Ok(())
}
