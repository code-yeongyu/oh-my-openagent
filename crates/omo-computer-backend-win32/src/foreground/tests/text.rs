use omo_computer_core::backend::{Delivered, InputEvent, Refusal};
use omo_computer_core::error::EngineCode;

use crate::foreground::text::post_text;

const FAILED: Refusal = Refusal::bare(EngineCode::InputFailed);

/// Types `text` until `stop` posts went out; the posts, and what was reported.
fn typed(text: &str, stop: usize, fail: usize) -> (Vec<String>, (u32, u32), bool, bool) {
    let mut posts: Vec<String> = Vec::new();
    let delivery = post_text(
        &mut posts,
        text,
        &mut |posts, event| {
            let InputEvent::Text(piece) = event else {
                panic!("only text is posted");
            };
            if posts.len() == fail {
                return Err(FAILED);
            }
            posts.push(piece.clone());
            Ok(Delivered { count: 1, of: 1 })
        },
        &mut |posts| posts.len() == stop,
    );
    let failed = delivery.refusal == Some(FAILED);
    (
        posts,
        (delivery.sent, delivery.of),
        delivery.interrupted,
        failed,
    )
}

#[test]
fn text_stops_between_characters_and_reports_the_characters_that_went_out() {
    let whole = typed("a\r\nb", usize::MAX, usize::MAX);
    let pieces = ["a", "\r\n", "b"].map(str::to_owned).to_vec();
    assert_eq!(whole, (pieces, (4, 4), false, false));
    let cut = typed("a\r\nb", 2, usize::MAX);
    let pieces = ["a", "\r\n"].map(str::to_owned).to_vec();
    assert_eq!(cut, (pieces, (3, 4), true, false));
}

#[test]
fn the_first_character_is_never_held_back_and_a_refusal_ends_the_text() {
    let first = typed("ab", 0, usize::MAX);
    assert_eq!(first.1, (2, 2));
    let failed = typed("ab", usize::MAX, 1);
    assert_eq!(failed, (vec!["a".to_owned()], (1, 2), false, true));
}
