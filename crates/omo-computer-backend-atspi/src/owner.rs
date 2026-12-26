//! Which accessible frame is a native window, unless the desktop names the frame itself: the same
//! process, the same title, and where two windows share both, the frame that sits where the window
//! does. An unclear answer is a refusal, never the topmost guess.

use omo_computer_core::backend::Refusal;
use omo_computer_core::error::{EngineCode, Reason};

use crate::bus::{Extents, ObjectFacts, ObjectId};

/// One window as the display backend lists it.
#[derive(Debug, Clone, PartialEq)]
pub struct NativeWindow {
    pub id: String,
    /// Its accessible object, on a desktop that lists its windows by them.
    pub object: Option<ObjectId>,
    pub app: String,
    pub pid: u32,
    pub process_start: u64,
    pub title: String,
    pub focused: bool,
    /// In root device pixels.
    pub bounds: Extents,
    /// Device pixels per logical point.
    pub scale: f64,
}

/// The display backend's window list, read when a window is observed or acted in.
pub trait WindowSource: Send {
    fn windows(&mut self) -> Vec<NativeWindow>;
}

pub const FRAME_ROLES: [&str; 5] = ["frame", "window", "dialog", "file chooser", "alert"];

/// Extents that place nothing: GTK 4 on X11 reports every frame at the origin.
fn placed(extents: Option<Extents>) -> Option<Extents> {
    extents.filter(|e| e.width > 0 && e.height > 0 && (e.x, e.y) != (0, 0))
}

/// `extents` in device pixels when the toolkit counts `factor` of them per unit.
fn scaled(extents: Extents, factor: f64) -> [f64; 4] {
    [extents.x, extents.y, extents.width, extents.height].map(|value| f64::from(value) * factor)
}

fn distance(frame: Extents, factor: f64, window: Extents) -> f64 {
    let pairs = scaled(frame, factor).into_iter().zip(scaled(window, 1.0));
    pairs.map(|(a, b)| (a - b).abs()).sum()
}

/// How many device pixels one unit of the frame's extents is: 1, or the window's scale for a
/// toolkit that scales its windows itself. Whichever puts the frame nearer to the window.
#[must_use]
pub fn unit(frame: Option<Extents>, window: &NativeWindow) -> Option<f64> {
    let frame = placed(frame)?;
    if window.bounds.width == 0 || window.bounds.height == 0 {
        // The desktop does not say where its windows are, so nothing in them has a place either.
        return None;
    }
    let whole = distance(frame, 1.0, window.bounds);
    Some(if distance(frame, window.scale, window.bounds) < whole {
        window.scale
    } else {
        1.0
    })
}

fn nearest(frame: Extents, windows: &[&NativeWindow]) -> Option<String> {
    let fit = |window: &NativeWindow| {
        distance(frame, 1.0, window.bounds).min(distance(frame, window.scale, window.bounds))
    };
    let best = windows
        .iter()
        .map(|window| fit(window))
        .min_by(f64::total_cmp)?;
    let mut at_best = windows
        .iter()
        .filter(|window| fit(window).total_cmp(&best).is_eq());
    let window = at_best.next()?;
    at_best.next().is_none().then(|| window.id.clone())
}

/// The frame of `target` among `frames`, the top-level objects of its process.
///
/// # Errors
/// `AxUnsupported{snapshot_unsupported}` when no frame is the window's, and
/// `InvalidTarget{ambiguous}` when more than one could be.
pub fn join(
    target: &NativeWindow,
    windows: &[NativeWindow],
    frames: Vec<(ObjectId, ObjectFacts)>,
) -> Result<(ObjectId, ObjectFacts), Refusal> {
    let titled: Vec<_> = frames
        .into_iter()
        .filter(|(_, facts)| FRAME_ROLES.contains(&facts.role.as_str()))
        .filter(|(_, facts)| facts.name.as_deref().unwrap_or_default() == target.title)
        .collect();
    let twins: Vec<&NativeWindow> = windows
        .iter()
        .filter(|window| window.pid == target.pid && window.title == target.title)
        .collect();
    let missing = Refusal::new(EngineCode::AxUnsupported, Reason::SnapshotUnsupported);
    let ambiguous = Refusal::new(EngineCode::InvalidTarget, Reason::Ambiguous);
    if titled.is_empty() {
        return Err(missing);
    }
    if titled.len() == 1 && twins.len() <= 1 {
        return titled.into_iter().next().ok_or(missing);
    }
    if titled
        .iter()
        .any(|(_, facts)| placed(facts.extents).is_none())
    {
        return Err(ambiguous);
    }
    let mut own = titled.into_iter().filter(|(_, facts)| {
        placed(facts.extents)
            .and_then(|e| nearest(e, &twins))
            .as_ref()
            == Some(&target.id)
    });
    match (own.next(), own.next()) {
        (Some(frame), None) => Ok(frame),
        _ => Err(ambiguous),
    }
}
