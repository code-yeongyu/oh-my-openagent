use crate::keys::keymap::{key, Key, COMMAND, CONTROL, OPTION, SHIFT};

#[test]
fn names_resolve_to_the_ansi_key_codes_and_modifier_flags() {
    let cases = [
        ("cmd", 55, COMMAND),
        ("Meta", 55, COMMAND),
        ("ctrl", 59, CONTROL),
        ("opt", 58, OPTION),
        ("SHIFT", 56, SHIFT),
        ("Return", 36, 0),
        ("backspace", 51, 0),
        ("delete", 117, 0),
        ("f20", 90, 0),
        ("A", 0, 0),
        ("`", 50, 0),
    ];
    for (name, code, flag) in cases {
        assert_eq!(key(name), Some(Key { code, flag }), "{name}");
    }
    for unknown in ["", "f21", "hyper", "ab", "\u{e9}"] {
        assert_eq!(key(unknown), None, "{unknown:?}");
    }
}
