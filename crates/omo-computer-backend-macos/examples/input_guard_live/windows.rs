//! The windows a kit opened before it started this program: their events come through a file, because the
//! backend leaves out the windows of its own children.

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use omo_computer_backend_macos::foreground::os::MacDesk;
use omo_computer_backend_macos::foreground::seam::Desk;
use omo_computer_backend_macos::guard::GuardView;

const COMES_FORWARD: Duration = Duration::from_secs(5);

/// Milliseconds since 1970, the clock the windows write.
pub fn wall_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |since| since.as_secs_f64() * 1_000.0)
}

/// `click <window> <ms>`, one line per click a window got.
pub struct Events(pub PathBuf);

impl Events {
    /// The windows clicked since `from_ms`, and when.
    pub fn clicks(&self, from_ms: f64) -> Result<Vec<(String, f64)>, String> {
        let text = fs::read_to_string(&self.0).map_err(|error| error.to_string())?;
        Ok(text
            .lines()
            .filter_map(|line| {
                let mut words = line.split(' ');
                let (Some("click"), Some(window), Some(at)) =
                    (words.next(), words.next(), words.next())
                else {
                    return None;
                };
                let at: f64 = at.parse().ok()?;
                (at >= from_ms).then(|| (window.to_owned(), at))
            })
            .collect())
    }

    pub fn next_click(
        &self,
        from_ms: f64,
        within: Duration,
    ) -> Result<Option<(String, f64)>, String> {
        let give_up = Instant::now() + within;
        loop {
            if let Some(click) = self.clicks(from_ms)?.into_iter().next() {
                return Ok(Some(click));
            }
            if Instant::now() >= give_up {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

pub fn desk() -> Result<MacDesk, String> {
    MacDesk::open(GuardView::default()).ok_or_else(|| "a private symbol did not resolve".into())
}

/// Puts the user back into his own application, where every try starts.
pub fn user_in_front(desk: &mut MacDesk, user: u32) -> Result<(), String> {
    let give_up = Instant::now() + COMES_FORWARD;
    let mut since = None;
    desk.activate(user, true);
    while Instant::now() < give_up {
        if desk.front_pid() == Some(user) {
            if since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(300) {
                return Ok(());
            }
        } else {
            since = None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Err("the user's window did not come to the front".into())
}
