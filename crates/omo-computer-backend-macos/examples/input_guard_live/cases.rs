//! The measured cases, one `ROW` each. No case waits a fixed time for nothing to happen: a marker
//! key posted later arrives, and a key that was withheld has not come before it.

use std::time::{Duration, Instant};

use super::app::App;
use super::guard_process::{GuardProcess, TAG};
use super::lease::{end_by, ms};
use super::post::{self, now_ns};

pub const A: u16 = 0;
const MARKER: u16 = 1;
pub const ESCAPE: u16 = 53;
pub const GOT_A: &str = "key 0";
const GOT_MARKER: &str = "key 1";
const GOT_CLICK: &str = "click";

const LEASE_ENDS_WITHIN_MS: f64 = 500.0;
/// The guard's own limit on a busy session, and room for one more posting process.
const BUSY_ENDS_WITHIN_MS: f64 = 1_000.0;
const GIVES_UP: Duration = Duration::from_secs(20);

pub type Case = fn(&App) -> Result<String, String>;

pub fn ensure(holds: bool, facts: String) -> Result<String, String> {
    if holds {
        Ok(facts)
    } else {
        Err(facts)
    }
}

/// What the app got between the case and a marker posted now.
pub fn received(app: &App, marker_tag: i64) -> Result<Vec<String>, String> {
    post::key(MARKER, marker_tag)?;
    Ok(app.until(GOT_MARKER)?.0)
}

fn unguarded(app: &App) -> Result<String, String> {
    let posted = post::key(A, 0)?;
    let (_, key) = app.until(GOT_A)?;
    let clicked = post::click(app.center)?;
    let (_, click) = app.until(GOT_CLICK)?;
    Ok(format!(
        "key_ms={:.1} click_ms={:.1}",
        ms(posted, key),
        ms(clicked, click)
    ))
}

fn yields_to_a_key(app: &App) -> Result<String, String> {
    let ended = end_by(A, false)?;
    let got = received(app, 0)?;
    ensure(
        ended.after_ms <= LEASE_ENDS_WITHIN_MS && ended.may_retake && got.is_empty(),
        format!(
            "ended_ms={:.1} fixture_got={got:?} may_retake={}",
            ended.after_ms, ended.may_retake
        ),
    )
}

fn stops_on_escape(app: &App, hold: bool) -> Result<String, String> {
    let ended = end_by(ESCAPE, hold)?;
    let got = received(app, 0)?;
    ensure(
        ended.after_ms <= LEASE_ENDS_WITHIN_MS && !ended.may_retake && got.is_empty(),
        format!(
            "ended_ms={:.1} fixture_got={got:?} may_retake={}",
            ended.after_ms, ended.may_retake
        ),
    )
}

fn yields_to_a_click(app: &App) -> Result<String, String> {
    let mut guard = GuardProcess::arm("yield")?;
    post::click(app.center)?;
    let poll = guard.ended_by()?;
    guard.ask("disarm")?;
    let got = received(app, 0)?;
    ensure(
        got.is_empty() && poll == "Ok(Some(Human))",
        format!("fixture_got={got:?} poll={poll}"),
    )
}

/// Arms a holding guard and shows that it withholds a key while the engine's own arrives.
fn holding(app: &App) -> Result<GuardProcess, String> {
    let mut guard = GuardProcess::arm("hold")?;
    post::key(A, 0)?;
    let got = received(app, TAG)?;
    let poll = guard.ask("poll")?;
    if got.is_empty() && poll == "Ok(None)" {
        Ok(guard)
    } else {
        Err(format!("not holding: fixture_got={got:?} poll={poll}"))
    }
}

/// Posts the user's key until the app gets one: how long after `since`, and how many it took.
pub fn input_is_back(app: &App, since: u64) -> Result<(f64, usize), String> {
    let give_up = Instant::now() + GIVES_UP;
    for posts in 1.. {
        post::key(A, 0)?;
        if let Some((at, line)) = app.next(Duration::from_millis(20)) {
            if line == GOT_A {
                return Ok((ms(since, at), posts));
            }
            return Err(format!("the app got {line}"));
        }
        if Instant::now() >= give_up {
            break;
        }
    }
    Err("the user's keys never came back".into())
}

/// Takes what is left of the keys `input_is_back` posted, up to a marker.
pub fn settle(app: &App) -> Result<(), String> {
    let got = received(app, 0)?;
    if got.iter().all(|line| line == GOT_A) {
        Ok(())
    } else {
        Err(format!("the app got {got:?}"))
    }
}

fn holds_and_disarms(app: &App) -> Result<String, String> {
    let mut guard = holding(app)?;
    guard.ask("disarm")?;
    let posted = post::key(A, 0)?;
    let (before, at) = app.until(GOT_A)?;
    ensure(
        before.is_empty(),
        format!(
            "withheld=1 engine_key=1 after_disarm_ms={:.1}",
            ms(posted, at)
        ),
    )
}

/// The session never polls: the guard alone has to give the input back.
fn escape_under_a_busy_session(app: &App, policy: &str) -> Result<String, String> {
    let mut guard = GuardProcess::arm(policy)?;
    let escaped = post::key(ESCAPE, 0)?;
    let (back, posts) = input_is_back(app, escaped)?;
    let poll = guard.ask("poll")?;
    guard.ask("disarm")?;
    settle(app)?;
    ensure(
        back <= BUSY_ENDS_WITHIN_MS && poll == "Ok(Some(Escape))",
        format!("input_back_ms={back:.1} posts={posts} poll={poll}"),
    )
}

fn killed(app: &App) -> Result<String, String> {
    let mut guard = holding(app)?;
    let at = now_ns();
    guard.kill()?;
    let (back, posts) = input_is_back(app, at)?;
    settle(app)?;
    ensure(
        back <= LEASE_ENDS_WITHIN_MS,
        format!("withheld=1 input_back_ms={back:.1} posts={posts}"),
    )
}

/// Nothing in a stopped process can act, so macOS turns the tap off: every later key passes, the
/// guard says so once it runs again, and it does not come back.
fn stopped(app: &App) -> Result<String, String> {
    let mut guard = holding(app)?;
    guard.stop()?;
    let (back, posts) = input_is_back(app, now_ns())?;
    settle(app)?;
    guard.resume()?;
    let poll = guard.ask("poll")?;
    post::key(A, 0)?;
    let again = received(app, 0)?;
    ensure(
        poll.starts_with("Err(") && again == [GOT_A],
        format!("withheld=1 input_back_ms={back:.1} posts={posts} then={again:?} poll={poll}"),
    )
}

/// The session sees that the guard's thread stands still before the user types anything.
fn frozen(app: &App) -> Result<String, String> {
    let mut guard = holding(app)?;
    let at = now_ns();
    let froze = guard.ask("freeze")?;
    let poll = guard.ended_by()?;
    let seen = ms(at, now_ns());
    let disarm = guard.ask("disarm")?;
    let (back, posts) = input_is_back(app, at)?;
    settle(app)?;
    ensure(
        froze == "Ok(())"
            && poll.starts_with("Err(")
            && disarm == "disarmed"
            && back <= BUSY_ENDS_WITHIN_MS,
        format!("withheld=1 seen_ms={seen:.1} input_back_ms={back:.1} posts={posts} poll={poll}"),
    )
}

pub fn run(fixture: &str) -> Result<(), String> {
    let app = App::start(fixture, None)?;
    let cases: [(&str, Case); 12] = [
        ("unguarded-control", unguarded),
        ("lease-yields-to-key", yields_to_a_key),
        ("lease-yield-escape", |app| stops_on_escape(app, false)),
        ("lease-hold-escape", |app| stops_on_escape(app, true)),
        ("guard-yields-to-click", yields_to_a_click),
        ("guard-holds-then-disarms", holds_and_disarms),
        ("busy-session-yield-escape", |app| {
            escape_under_a_busy_session(app, "yield")
        }),
        ("busy-session-hold-escape", |app| {
            escape_under_a_busy_session(app, "hold")
        }),
        ("guard-process-killed", killed),
        ("guard-process-stopped", stopped),
        ("guard-thread-frozen", frozen),
        ("unguarded-again", unguarded),
    ];
    run_all(&app, &cases)
}

pub fn run_all(app: &App, cases: &[(&str, Case)]) -> Result<(), String> {
    let mut failed = 0;
    for (name, case) in cases {
        if !row(name, &case(app)) {
            failed += 1;
            // What a failed case left unread must not be read as the next one's.
            settle(app)?;
        }
    }
    match failed {
        0 => Ok(()),
        _ => Err(format!("{failed} of {} cases failed", cases.len())),
    }
}

/// Run on a build whose tap only listens: the user's key must arrive, or the cases prove nothing.
pub fn listen_only_control(fixture: &str) -> Result<(), String> {
    let app = App::start(fixture, None)?;
    let mut guard = GuardProcess::arm("yield")?;
    post::key(A, 0)?;
    guard.ended_by()?;
    guard.ask("disarm")?;
    let got = received(&app, 0)?;
    let result = ensure(got == [GOT_A], format!("fixture_got={got:?}"));
    row("listen-only-control", &result);
    result.map(|_| ())
}

/// Asks the person at the Mac for something. The kit shows it and rings the bell.
pub fn ask(what: &str, within: Duration) {
    println!("ASK\t{}\t{what}", within.as_secs());
}

/// A case nobody could judge is no failure and never a pass.
pub fn not_run(case: &str, why: &str) {
    let image = std::env::var("PROBE_IMAGE").unwrap_or_default();
    println!("ROW\t{case}\t{image}\tNOT RUN\t{why}");
}

pub fn row(case: &str, result: &Result<String, String>) -> bool {
    let image = std::env::var("PROBE_IMAGE").unwrap_or_default();
    let (verdict, facts) = match result {
        Ok(facts) => ("PASS", facts),
        Err(facts) => ("FAIL", facts),
    };
    println!("ROW\t{case}\t{image}\t{verdict}\t{facts}");
    result.is_ok()
}
