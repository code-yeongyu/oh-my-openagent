//! What a frame shows, and where a mark lands on it.

use crate::capture::pixels::{draw_crosshair, is_blank, is_near_black, join};
use crate::capture::types::RawFrame;
use crate::displays::PhysRect;

const BLACK: [u8; 4] = [0, 0, 0, 255];
const RED: [u8; 4] = [0, 0, 255, 255];
const WHITE: [u8; 4] = [255; 4];
const CLEAR_WHITE: [u8; 4] = [255, 255, 255, 0];

#[test]
fn a_frame_is_blank_only_when_no_pixel_shows_a_colour() {
    for (pixels, blank) in [
        (vec![BLACK, CLEAR_WHITE], true),
        (vec![BLACK, WHITE], false),
        (vec![BLACK, RED], false),
    ] {
        assert_eq!(is_blank(&pixels.concat()), blank, "{pixels:?}");
    }
}

#[test]
fn a_strong_colour_is_not_near_black() {
    assert!(is_near_black(&BLACK.repeat(16)));
    assert!(!is_near_black(&RED.repeat(16)));
}

#[test]
fn a_crosshair_at_the_edge_does_not_wrap_to_the_other_side() {
    let mut bgra = BLACK.repeat(100);
    draw_crosshair(&mut bgra, 10, 10, 0.0, 5.0);
    let drawn: Vec<usize> = (0..100)
        .filter(|at| bgra[at * 4..at * 4 + 4] == WHITE)
        .collect();
    assert_eq!(drawn, [10, 20, 30, 40, 50, 51, 52, 53, 54, 60, 70, 80, 90]);
}

#[test]
fn displays_without_an_area_make_no_picture() {
    let empty = RawFrame {
        width: 0,
        height: 5,
        bgra: Vec::new(),
        origin: PhysRect {
            x: 0,
            y: 0,
            width: 0,
            height: 5,
        },
    };
    assert!(join(vec![empty.clone(), empty]).is_none());
}
