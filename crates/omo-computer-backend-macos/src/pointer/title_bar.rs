//! The title bar band: a click there raises or drags the window, which a background click must
//! never do.

use omo_computer_core::listing::Rect;

/// The tallest standard title bar, one unified with a toolbar.
const TALLEST: f64 = 52.0;

/// The band's height in points. The close button sits centred in it, so its distance from the
/// top gives the height; without a usable button the tallest bar is assumed.
pub(super) fn height(window: &Rect, close_button: Option<Rect>) -> f64 {
    close_button
        .map(|button| 2.0 * (button.y + button.height / 2.0 - window.y))
        .filter(|height| *height > 0.0 && *height <= TALLEST)
        .unwrap_or(TALLEST)
}
