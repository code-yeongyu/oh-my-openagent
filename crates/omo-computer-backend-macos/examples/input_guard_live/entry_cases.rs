//! A click while a lease is entering a window, with no guard armed: on a sibling window that gets it, and
//! on the wanted window itself.

use std::path::Path;
use std::time::{Duration, Instant};

use omo_computer_backend_macos::foreground::os::MacDesk;
use omo_computer_backend_macos::foreground::{MacForeground, SpaceVisits};
use omo_computer_core::backend::foreground::Foreground;
use omo_computer_core::error::EngineCode;

use super::cases::{ask, ensure, not_run, row};
use super::post;
use super::windows::{desk, user_in_front, wall_ms, Events};

/// How many tries with a click inside the entry a case needs.
pub const ENOUGH: usize = 3;
pub const TRIES: u32 = 24;
pub const SAMPLE_EVERY: Duration = Duration::from_millis(5);
const WATCHED_AFTER: Duration = Duration::from_secs(1);

pub type Point = (f64, f64);

/// The window to enter, the window to click, where, the user's process and the windows' events.
pub struct Scene {
    pub target: String,
    pub clicked: String,
    pub at: Point,
    pub user: u32,
    pub events: Events,
}

impl Scene {
    pub fn read(args: &[&str]) -> Result<Self, String> {
        let [target, clicked, x, y, user, events] = args else {
            return Err("<target> <clicked> <x> <y> <user pid> <events>".into());
        };
        let number = |text: &str| text.parse().map_err(|_| format!("not a number: {text}"));
        Ok(Self {
            target: (*target).to_owned(),
            clicked: (*clicked).to_owned(),
            at: (number(x)?, number(y)?),
            user: user.parse().map_err(|_| "no pid")?,
            events: Events(Path::new(events).to_owned()),
        })
    }
}

pub fn lease() -> Result<MacForeground<MacDesk>, String> {
    Ok(MacForeground::new(desk()?, SpaceVisits::Allowed))
}

/// Enters without a click: how long a click has to hit the entry.
pub fn usual_entry(scene: &Scene, desk: &mut MacDesk) -> Result<Duration, String> {
    user_in_front(desk, scene.user)?;
    let started = Instant::now();
    lease()?
        .enter(&scene.target)
        .map_err(|refusal| format!("the entry without a click: {refusal:?}"))?;
    Ok(started.elapsed())
}

/// One entry and the click of it, if there was one inside.
struct Try {
    entered: Result<(), EngineCode>,
    /// The windows in front from the click on, each once in order.
    fronts: Vec<String>,
}

/// `click_after` is `None` when a person clicks. Answers `None` when no click fell into the entry.
fn try_entry(
    scene: &Scene,
    desk: &mut MacDesk,
    click_after: Option<Duration>,
) -> Result<Option<Try>, String> {
    user_in_front(desk, scene.user)?;
    let mut lease = lease()?;
    let began = wall_ms();
    let at = scene.at;
    let clicker = click_after.map(|after| {
        std::thread::spawn(move || {
            std::thread::sleep(after);
            post::click_here(at)
        })
    });
    let entered = lease.enter(&scene.target).map(drop).map_err(|r| r.code);
    let ended = wall_ms();
    if let Some(clicker) = clicker {
        clicker.join().map_err(|_| "the clicker panicked")??;
    }
    let mut fronts: Vec<String> = Vec::new();
    let until = Instant::now() + WATCHED_AFTER;
    while Instant::now() < until {
        let front = lease.origin().ok().and_then(|origin| origin.front_window);
        if let Some(front) = front.filter(|front| fronts.last() != Some(front)) {
            fronts.push(front);
        }
        std::thread::sleep(SAMPLE_EVERY);
    }
    let clicks = scene.events.clicks(began)?;
    let is_inside = clicks
        .iter()
        .any(|(window, at)| *window == scene.clicked && *at <= ended);
    Ok(is_inside.then_some(Try { entered, fronts }))
}

/// Tries entries until enough of them had a click inside, posted or a person's.
fn entries(scene: &Scene, by_person: Option<Duration>) -> Result<Vec<Try>, String> {
    let mut desk = desk()?;
    let usual = usual_entry(scene, &mut desk)?;
    println!("NOTE\tentry_ms={}", usual.as_millis());
    let mut hits = Vec::new();
    if let Some(limit) = by_person {
        ask(
            "click the window titled CLICK HERE about twice a second, until the kit says stop",
            limit,
        );
        let until = Instant::now() + limit;
        while Instant::now() < until && hits.len() < ENOUGH {
            hits.extend(try_entry(scene, &mut desk, None)?);
        }
    } else {
        for n in 0..TRIES {
            if hits.len() == ENOUGH {
                break;
            }
            hits.extend(try_entry(scene, &mut desk, Some(usual * n / TRIES))?);
        }
    }
    user_in_front(&mut desk, scene.user)?;
    Ok(hits)
}

/// The window the user chose stays in front and is not left again.
fn stays(one: &Try, window: &str) -> bool {
    one.fronts.last().is_some_and(|front| front == window)
        && one.fronts.iter().filter(|front| *front == window).count() == 1
}

/// `landed`: a sibling window of the target. `wanted`: the target itself.
pub fn click_during_entry(
    how: &str,
    by: &str,
    seconds: &str,
    scene: &[&str],
) -> Result<(), String> {
    let scene = Scene::read(scene)?;
    let is_wanted = match how {
        "landed" => false,
        "wanted" => true,
        _ => return Err("landed or wanted".into()),
    };
    let person = Duration::from_secs(seconds.parse().map_err(|_| "how long?")?);
    let case = format!("click-{how}-{by}");
    let hits = entries(&scene, (by == "person").then_some(person))?;
    if hits.len() < ENOUGH {
        not_run(
            &case,
            &format!("{} of {ENOUGH} clicks fell into an entry", hits.len()),
        );
        return Ok(());
    }
    let is_right = |one: &Try| {
        let answer = if is_wanted {
            one.entered == Ok(())
        } else {
            one.entered == Err(EngineCode::UserIntervened)
        };
        answer && stays(one, &scene.clicked)
    };
    let facts: Vec<_> = hits
        .iter()
        .map(|one| format!("{:?} fronts={:?}", one.entered, one.fronts))
        .collect();
    let result = ensure(
        hits.iter().all(is_right),
        format!("input={by} clicked={} {}", scene.clicked, facts.join("; ")),
    );
    row(&case, &result);
    result.map(|_| ())
}
