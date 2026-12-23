use crate::keys::records::{focus, key_window};

const WINDOW: u32 = 0x0a0b_0c0d;

/// The bytes that are not zero, as (offset, value).
fn set(record: &[u8]) -> Vec<(usize, u8)> {
    let bytes = record.iter().copied().enumerate();
    bytes.filter(|(_, byte)| *byte != 0).collect()
}

#[test]
fn the_focus_record_names_the_window_and_never_defocuses() {
    let window = [(0x3c, 0x0d), (0x3d, 0x0c), (0x3e, 0x0b), (0x3f, 0x0a)];
    let expected = [&[(0x04, 0xf8), (0x08, 0x0d)][..], &window, &[(0x8a, 0x01)]].concat();
    assert_eq!(set(&focus(WINDOW)), expected);
}

#[test]
fn the_key_window_pair_has_no_location_and_no_focus_marker() {
    let window = [(0x3c, 0x0d), (0x3d, 0x0c), (0x3e, 0x0b), (0x3f, 0x0a)];
    let location: Vec<_> = (0x20..0x30).map(|at| (at, 0xff)).collect();
    for (record, kind) in key_window(WINDOW).iter().zip([0x01, 0x02]) {
        let expected = [
            &[(0x04, 0xf8), (0x08, kind)][..],
            &location,
            &[(0x3a, 0x10)],
            &window,
        ]
        .concat();
        assert_eq!(set(record), expected);
    }
}
