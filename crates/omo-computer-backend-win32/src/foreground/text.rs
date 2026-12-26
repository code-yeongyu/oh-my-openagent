//! Text as strokes that can stop between any two characters.

use omo_computer_core::backend::{BackendResult, Delivered, InputEvent};
use omo_computer_core::intervention::{scalars, TextDelivery};

/// The characters of `text`, a `\r\n` in one piece because it is one press of Enter.
pub(super) fn pieces(text: &str) -> impl Iterator<Item = &str> {
    let mut rest = text;
    std::iter::from_fn(move || {
        let first = rest.chars().next()?;
        let length = if rest.starts_with("\r\n") {
            2
        } else {
            first.len_utf8()
        };
        let (piece, after) = rest.split_at(length);
        rest = after;
        Some(piece)
    })
}

/// Posts `text` one character at a time and asks `interrupt` before each one after the first.
/// `host` is the backend: its `post_text` has to lend itself to both.
pub fn post_text<H: ?Sized>(
    host: &mut H,
    text: &str,
    post: &mut dyn FnMut(&mut H, &InputEvent) -> BackendResult<Delivered>,
    interrupt: &mut dyn FnMut(&mut H) -> bool,
) -> TextDelivery {
    let mut delivery = TextDelivery {
        sent: 0,
        of: scalars(text),
        refusal: None,
        interrupted: false,
    };
    for piece in pieces(text) {
        if delivery.sent > 0 && interrupt(host) {
            delivery.interrupted = true;
            break;
        }
        if let Err(refusal) = post(host, &InputEvent::Text(piece.to_owned())) {
            delivery.refusal = Some(refusal);
            break;
        }
        delivery.sent += scalars(piece);
    }
    delivery
}
