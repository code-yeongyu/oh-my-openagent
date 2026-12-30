//! The stop chord on a real keyboard stream: over an app in front and one in full screen, with a lease
//! and without, and every way the listener goes deaf. Rows are printed as the guard's cases print them.

use std::time::{Duration, Instant};

use super::app::App;
use super::cases::{ask, ensure, input_is_back, not_run, received, row, run_all, settle, Case};
use super::guard_process::GuardProcess;
use super::lease::ms;
use super::post::{self, now_ns};

pub use super::cases::ESCAPE;

/// Control, Option and Command.
pub const CHORD_FLAGS: u64 = 0x1C_0000;
const GOT_CHORD: &str = "key 53";
const HEARD: &str = "Ok(true)";
const QUIET: &str = "Ok(false)";
const HEARD_WITHIN_MS: f64 = 500.0;

fn listen() -> Result<GuardProcess, String> {
    let mut engine = GuardProcess::start(&["stop"])?;
    match engine.ask("poll")?.as_str() {
        QUIET => Ok(engine),
        other => Err(format!("the listener does not hear: {other}")),
    }
}

/// The app in front gets the chord and the engine hears it.
fn heard(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    let posted = post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let poll = engine.ended_by()?;
    let after = ms(posted, now_ns());
    let got = received(app, 0)?;
    let again = engine.ask("poll")?;
    ensure(
        poll == HEARD && again == QUIET && got == [GOT_CHORD] && after <= HEARD_WITHIN_MS,
        format!("heard_ms={after:.1} poll={poll} again={again} fixture_got={got:?}"),
    )
}

/// The marker reaches the app after the engine's own chord did, and the listener was in the same stream.
fn engines_own(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    let sent = engine.ask("send-chord")?;
    let got = received(app, 0)?;
    let poll = engine.ask("poll")?;
    ensure(
        sent == "Ok(())" && got == [GOT_CHORD] && poll == QUIET,
        format!("sent={sent} fixture_got={got:?} poll={poll}"),
    )
}

fn under_a_lease(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    let lease = engine.ask("lease")?;
    post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let poll = engine.ended_by()?;
    let ended = engine.ask("lease-poll")?;
    engine.ask("disarm")?;
    let got = received(app, 0)?;
    ensure(
        lease == "Ok(())" && poll == HEARD && ended == "Ok(Some(Escape))" && got.is_empty(),
        format!("poll={poll} lease_ended={ended} fixture_got={got:?}"),
    )
}

/// The guard of a lease that is over lets the second chord through, so both taps see it. The engine
/// reads the latch as fast as it can, which is when one press could count twice.
fn seen_by_both(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    engine.ask("lease")?;
    let ended = post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let first = engine.ended_by()?;
    input_is_back(app, ended)?;
    settle(app)?;
    post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let second = engine.ended_by()?;
    let got = received(app, 0)?;
    let again = engine.ask("poll")?;
    engine.ask("disarm")?;
    ensure(
        first == HEARD && second == HEARD && again == QUIET && got == [GOT_CHORD],
        format!("first={first} second={second} again={again} fixture_got={got:?}"),
    )
}

/// Pressed, not read, and the listener replaced.
fn over_a_new_start(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    engine.ask("lease")?;
    post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    engine.ask("disarm")?;
    engine.ask("start")?;
    let poll = engine.ended_by()?;
    settle(app)?;
    ensure(poll == HEARD, format!("poll={poll}"))
}

/// A thread that stands still is read deaf before anybody types.
fn frozen(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    let froze = engine.ask("freeze")?;
    let poll = engine.ended_by()?;
    let reason = engine.ask("reason")?;
    settle(app)?;
    ensure(
        froze == "Ok(())" && poll.starts_with("Err(") && reason == "Some(HookInstallFailed)",
        format!("poll={poll} reason={reason}"),
    )
}

/// A chord pressed while the whole engine stood still is heard afterwards, or the listener reads deaf:
/// within moments, for the first answer may come before the listener's thread ran again.
fn stopped(app: &App) -> Result<String, String> {
    over_a_pause(app, Duration::ZERO)
}

/// As [`stopped`], for longer than the listener's thread may be silent.
fn stopped_long(app: &App) -> Result<String, String> {
    over_a_pause(app, Duration::from_millis(700))
}

fn over_a_pause(app: &App, at_least: Duration) -> Result<String, String> {
    let mut engine = listen()?;
    engine.stop()?;
    let since = Instant::now();
    post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let got = received(app, 0)?;
    std::thread::sleep(at_least.saturating_sub(since.elapsed()));
    engine.resume()?;
    // The press waits at the tap, and the woken threads read it in no fixed order.
    let poll = engine.ended_by()?;
    ensure(
        poll != QUIET && got == [GOT_CHORD],
        format!("poll={poll} fixture_got={got:?}"),
    )
}

/// The user's keys go on when the engine dies.
fn killed(app: &App) -> Result<String, String> {
    let mut engine = listen()?;
    engine.kill()?;
    post::key_with(ESCAPE, 0, CHORD_FLAGS)?;
    let got = received(app, 0)?;
    ensure(got == [GOT_CHORD], format!("fixture_got={got:?}"))
}

/// The app in front hides its keys from every tap, as a password field does.
fn hidden(_app: &App) -> Result<String, String> {
    let mut engine = GuardProcess::start(&["stop"])?;
    let poll = engine.ask("poll")?;
    let reason = engine.ask("reason")?;
    ensure(
        poll.starts_with("Err(") && reason == "Some(SecureInputActive)",
        format!("poll={poll} reason={reason}"),
    )
}

pub fn run(fixture: &str) -> Result<(), String> {
    let window: [(&str, Case); 9] = [
        ("stop-chord-front-app", heard),
        ("stop-chord-engines-own", engines_own),
        ("stop-chord-under-lease", under_a_lease),
        ("stop-chord-seen-by-both", seen_by_both),
        ("stop-chord-over-restart", over_a_new_start),
        ("stop-listener-frozen", frozen),
        ("stop-listener-stopped", stopped),
        ("stop-listener-stopped-long", stopped_long),
        ("stop-listener-killed", killed),
    ];
    let full_screen: [(&str, Case); 2] = [
        ("stop-chord-full-screen", heard),
        ("stop-chord-full-screen-lease", under_a_lease),
    ];
    let results = [
        run_all(&App::start(fixture, None)?, &window),
        run_all(&App::start(fixture, Some("full-screen"))?, &full_screen),
    ];
    // Its keys reach no tap, so nothing is typed there.
    let secure = hidden(&App::start(fixture, Some("secure"))?);
    row("stop-listener-secure-input", &secure);
    results.into_iter().collect::<Result<Vec<()>, _>>()?;
    secure.map(|_| ())
}

/// A person presses the chord; macOS says when the key went down.
pub fn by_person(fixture: &str, seconds: &str) -> Result<(), String> {
    let limit = Duration::from_secs(seconds.parse().map_err(|_| "how long?")?);
    let _app = App::start(fixture, None)?;
    let mut engine = listen()?;
    ask("press Control+Option+Command+Escape once", limit);
    let give_up = Instant::now() + limit;
    let mut poll = engine.ask("poll")?;
    while poll == QUIET && Instant::now() < give_up {
        poll = engine.ask("poll")?;
    }
    let after = post::hardware_age_ms(post::KEY_DOWN);
    if poll == QUIET {
        not_run("stop-chord-by-person", "nobody pressed the chord in time");
        return Ok(());
    }
    let result = ensure(
        poll == HEARD && after <= HEARD_WITHIN_MS,
        format!("input=physical heard_ms={after:.1} poll={poll}"),
    );
    row("stop-chord-by-person", &result);
    result.map(|_| ())
}

/// Started from a terminal without the Accessibility grant: deaf, and macOS asks the user nothing. It
/// posts nothing.
pub fn ungranted() -> Result<(), String> {
    let mut engine = GuardProcess::start(&["stop"])?;
    let poll = engine.ask("poll")?;
    let reason = engine.ask("reason")?;
    let result = ensure(
        poll.starts_with("Err(") && reason == "Some(HookInstallFailed)",
        format!("poll={poll} reason={reason}"),
    );
    row("stop-listener-ungranted", &result);
    result.map(|_| ())
}
