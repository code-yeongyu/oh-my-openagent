use crate::capture::pixels::{draw_crosshair, is_blank, is_near_black, join};
use crate::capture::types::RawFrame;
use crate::displays::PhysRect;

/// Sixteen pixels of one colour, the last of them `last`.
fn frame(pixel: [u8; 4], last: [u8; 4]) -> Vec<u8> {
    let mut bgra = pixel.repeat(16);
    bgra[60..].copy_from_slice(&last);
    bgra
}

#[test]
fn only_a_frame_with_nothing_drawn_is_blank() {
    const BLACK: [u8; 4] = [0, 0, 0, 255];
    const CLEAR: [u8; 4] = [9, 9, 9, 0];
    const RED: [u8; 4] = [0, 0, 255, 255];
    for (pixel, last, blank) in [
        (BLACK, BLACK, true),
        (CLEAR, CLEAR, true),
        (CLEAR, BLACK, true),
        // One drawn pixel is a drawn window, also when two of its channels are zero.
        (BLACK, RED, false),
        (RED, RED, false),
    ] {
        assert_eq!(is_blank(&frame(pixel, last)), blank, "{pixel:?} {last:?}");
    }
}

#[test]
fn near_black_needs_every_channel_dark() {
    for (pixel, dark) in [
        ([16, 16, 16, 255], true),
        ([17, 0, 0, 255], false),
        ([0, 17, 0, 255], false),
        ([0, 0, 17, 255], false),
    ] {
        assert_eq!(is_near_black(&frame(pixel, pixel)), dark, "{pixel:?}");
    }
}

#[test]
fn a_crosshair_at_an_edge_stays_in_its_own_rows() {
    const SIDE: u32 = 12;
    for (x, y) in [(0, 0), (11, 0), (0, 11), (11, 11), (6, 6)] {
        let mut bgra = vec![0; 12 * 12 * 4];
        draw_crosshair(&mut bgra, SIDE, SIDE, f64::from(x), f64::from(y));
        for (at, pixel) in (0i32..).zip(bgra.as_chunks::<4>().0) {
            let (dx, dy) = ((at % 12 - x).abs(), (at / 12 - y).abs());
            let on_an_arm = (dx == 0 && dy <= 4) || (dy == 0 && dx <= 4);
            let expected = if on_an_arm { [255; 4] } else { [0; 4] };
            assert_eq!(*pixel, expected, "centre {x},{y} pixel {at}");
        }
    }
}

#[test]
fn no_frame_joins_to_nothing() {
    assert!(join(Vec::new()).is_none());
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
