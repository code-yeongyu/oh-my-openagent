//! The user's input at the very end of a lease: an Escape around the last poll and the disarm, and a key
//! that is still held when the lease is over. The `by_person` cases need a real keyboard.

use std::time::{Duration, Instant};

use omo_computer_core::error::Reason;
use omo_computer_session::Session;

use super::app::App;
use super::cases::{ask, ensure, not_run, received, row, A, ESCAPE, GOT_A};
use super::guard_process::GuardProcess;
use super::lease::{self, ms};
use super::post::{self, now_ns, KEY_DOWN};

const GOT_ESCAPE: &str = "key 53";
/// The Escapes are spread over this long before and after the release.
const AROUND: Duration = Duration::from_millis(8);
const FEWEST_PRESSES: u32 = 5;

/// The product's limit on a key that is still held after its lease (`DRAIN_WITHIN`).
const HELD_LIMIT_MS: f64 = 2_000.0;
const REPEAT_EVERY: Duration = Duration::from_millis(30);

fn wait_until(at: Instant) {
    while Instant::now() < at {
        std::hint::spin_loop();
    }
}

/// What became of one Escape: the app got it, the session took it for the user's stop, both or neither.
struct Fate {
    reached: bool,
    stopped: bool,
}

/// Reads up to a marker, so an Escape on its way has arrived somewhere, and asks for the next lease.
fn fate(app: &App, session: &mut Session) -> Result<Fate, String> {
    let reached = received(app, 0)?.iter().any(|line| line == GOT_ESCAPE);
    let stopped = match session.control_acquire() {
        Ok(_) => false,
        Err(refused) if refused.refusal.reason == Some(Reason::UserStopped) => true,
        Err(refused) => return Err(format!("the next lease: {:?}", refused.refusal)),
    };
    session.control_release();
    Ok(Fate { reached, stopped })
}

fn escape_at(app: &App, after_start: Duration) -> Result<Fate, String> {
    let mut session = lease::session(false)?;
    session
        .control_acquire()
        .map_err(|refused| format!("{refused:?}"))?;
    let start = Instant::now() + Duration::from_millis(20);
    let poster = std::thread::spawn(move || {
        wait_until(start + after_start);
        post::stroke(ESCAPE, 0, 0)
    });
    wait_until(start + AROUND);
    session.expire_idle_lease();
    session.control_release();
    poster.join().map_err(|_| "the poster panicked")??;
    fate(app, &mut session)
}

/// Every Escape is the user's stop or reaches the app. None is swallowed, and after one that was withheld
/// no second lease is taken.
pub fn escape_around_the_end(fixture: &str, times: &str) -> Result<(), String> {
    let times: u32 = times.parse().map_err(|_| "how often?")?;
    let app = App::start(fixture, None)?;
    let (mut stopped, mut reached, mut lost, mut both) = (0, 0, 0, 0);
    let result = (0..times)
        .try_for_each(|n| {
            let one = escape_at(&app, AROUND * 2 * n / times.max(1))?;
            match (one.reached, one.stopped) {
                (true, false) => reached += 1,
                (false, true) => stopped += 1,
                (false, false) => lost += 1,
                (true, true) => both += 1,
            }
            Ok(())
        })
        .and_then(|()| {
            ensure(
                lost == 0 && both == 0 && stopped > 0 && reached > 0,
                format!(
                    "input=posted trials={times} stop={stopped} reached_app={reached} lost={lost} both={both}"
                ),
            )
        });
    row("escape-around-lease-end", &result);
    result.map(|_| ())
}

/// Leases come and go while a person presses Escape. macOS says when a key of the keyboard went down.
pub fn escape_by_person(fixture: &str, seconds: &str) -> Result<(), String> {
    let limit = Duration::from_secs(seconds.parse().map_err(|_| "how long?")?);
    let app = App::start(fixture, None)?;
    ask("press Escape again and again, about twice a second", limit);
    let until = Instant::now() + limit;
    let (mut stopped, mut reached, mut lost) = (0, 0, 0);
    while Instant::now() < until && stopped + reached + lost < 40 {
        let mut session = lease::session(false)?;
        let began = Instant::now();
        session
            .control_acquire()
            .map_err(|refused| format!("{refused:?}"))?;
        std::thread::sleep(Duration::from_millis(120));
        session.expire_idle_lease();
        session.control_release();
        let pressed = post::hardware_age_ms(KEY_DOWN) < began.elapsed().as_secs_f64() * 1_000.0;
        let one = fate(&app, &mut session)?;
        match (one.reached, one.stopped) {
            (_, true) => stopped += 1,
            (true, false) => reached += 1,
            (false, false) if pressed => lost += 1,
            (false, false) => {}
        }
    }
    let facts = format!("input=physical stop={stopped} reached_app={reached} lost={lost}");
    if stopped + reached + lost < FEWEST_PRESSES {
        not_run("escape-by-person", &format!("too few presses: {facts}"));
        return Ok(());
    }
    let result = ensure(lost == 0 && stopped > 0, facts);
    row("escape-by-person", &result);
    result.map(|_| ())
}

/// Judges the repeats an app got of a key that was withheld and then held for `held_ms` past the disarm.
fn judge_held(how: &str, held_ms: f64, first: Option<f64>, count: usize) -> Result<String, String> {
    let facts =
        format!("input={how} held_ms={held_ms:.0} first_repeat_ms={first:?} repeats={count}");
    let is_right = if held_ms < HELD_LIMIT_MS {
        count == 0
    } else {
        first.is_some_and(|at| (HELD_LIMIT_MS - 100.0..=HELD_LIMIT_MS + 500.0).contains(&at))
    };
    ensure(is_right, facts)
}

fn held_after_the_end(app: &App, hold: Duration) -> Result<String, String> {
    let mut guard = GuardProcess::arm("yield")?;
    post::hold(A, true, false)?;
    guard.ended_by()?;
    guard.ask("disarm")?;
    let disarmed = now_ns();
    let until = Instant::now() + hold;
    let (mut first, mut count) = (None, 0);
    let mut next = Instant::now();
    while Instant::now() < until {
        post::hold(A, true, true)?;
        next += REPEAT_EVERY;
        while let Some(left) = next.checked_duration_since(Instant::now()) {
            if let Some((at, line)) = app.next(left) {
                if line == GOT_A {
                    first = first.or(Some(ms(disarmed, at)));
                    count += 1;
                }
            }
        }
    }
    post::hold(A, false, false)?;
    let held = ms(disarmed, now_ns());
    count += received(app, 0)?
        .iter()
        .filter(|line| *line == GOT_A)
        .count();
    judge_held("posted", held, first, count)
}

/// A key pressed under the lease is withheld, and so are its repeats after the lease, up to the limit.
pub fn held_key(fixture: &str) -> Result<(), String> {
    let app = App::start(fixture, None)?;
    let below = held_after_the_end(&app, Duration::from_millis(1_200));
    let past = held_after_the_end(&app, Duration::from_millis(3_500));
    let all = [
        row("held-key-below-the-limit", &below),
        row("held-key-past-the-limit", &past),
    ];
    if all == [true, true] {
        Ok(())
    } else {
        Err("a held key was not kept to its limit".into())
    }
}

/// The same with a real key: one short hold and one long one.
pub fn held_key_by_person(fixture: &str, seconds: &str) -> Result<(), String> {
    let limit = Duration::from_secs(seconds.parse().map_err(|_| "how long?")?);
    let app = App::start(fixture, None)?;
    let mut is_right = true;
    for (case, what) in [
        (
            "held-key-short-by-person",
            "press the A key and hold it for ONE second, then let go",
        ),
        (
            "held-key-long-by-person",
            "press the A key and hold it for FIVE seconds, then let go",
        ),
    ] {
        let mut guard = GuardProcess::arm("yield")?;
        ask(what, limit);
        let give_up = Instant::now() + limit;
        while guard.ask("poll")? == "Ok(None)" && Instant::now() < give_up {
            std::thread::sleep(Duration::from_millis(5));
        }
        guard.ask("disarm")?;
        if Instant::now() >= give_up {
            not_run(case, "nobody pressed the key in time");
            continue;
        }
        let disarmed = now_ns();
        let (mut first, mut count) = (None, 0);
        while post::is_held_down(A) && Instant::now() < give_up {
            if let Some((at, line)) = app.next(Duration::from_millis(5)) {
                if line == GOT_A {
                    first = first.or(Some(ms(disarmed, at)));
                    count += 1;
                }
            }
        }
        let held = ms(disarmed, now_ns());
        count += received(&app, 0)?
            .iter()
            .filter(|line| *line == GOT_A)
            .count();
        if held < 200.0 {
            not_run(case, &format!("the key was held for {held:.0} ms only"));
            continue;
        }
        is_right &= row(case, &judge_held("physical", held, first, count));
    }
    if is_right {
        Ok(())
    } else {
        Err("a held key was not kept to its limit".into())
    }
}
