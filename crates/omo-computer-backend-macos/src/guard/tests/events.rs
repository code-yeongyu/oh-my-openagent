use omo_computer_core::backend::input_guard::{GuardPolicy, GuardSignal, GuardVerdict, InputKind};

use super::kit::{by_engine, key, policy, repeat, A, ESCAPE, FLAGS_CHANGED, KEY_DOWN, KEY_UP, TAG};
use crate::guard::event::{read, Act, Held, RawEvent, Tapped};

fn act(raw: RawEvent) -> Act {
    match read(raw) {
        Tapped::Input { act, .. } => act,
        Tapped::Disabled => panic!("disabled"),
    }
}

#[test]
fn source_user_data_decides_whose_input_it_is() {
    let human = GuardVerdict::End(GuardSignal::Human);
    let escape = GuardVerdict::End(GuardSignal::Escape);
    let zero_engine = GuardPolicy {
        engine_tag: Some(0),
        hold: false,
    };
    let untagged_engine = GuardPolicy {
        engine_tag: None,
        hold: false,
    };
    for (what, user_data, keycode, policy, verdict) in [
        ("hardware", 0, A, policy(false), human),
        (
            "the engine",
            TAG.cast_signed(),
            A,
            policy(false),
            GuardVerdict::Pass,
        ),
        ("another program", 1, A, policy(false), human),
        (
            "a neighbouring tag",
            TAG.cast_signed() + 1,
            A,
            policy(false),
            human,
        ),
        (
            "hardware under hold",
            0,
            A,
            policy(true),
            GuardVerdict::Discard,
        ),
        ("Escape", 0, ESCAPE, policy(false), escape),
        ("Escape under hold", 0, ESCAPE, policy(true), escape),
        ("another program's Escape", 1, ESCAPE, policy(true), escape),
        (
            "the engine's Escape",
            TAG.cast_signed(),
            ESCAPE,
            policy(true),
            GuardVerdict::Pass,
        ),
        ("no engine tag", 0, A, untagged_engine, human),
        ("an engine tag of zero", 0, A, zero_engine, human),
    ] {
        let raw = RawEvent {
            user_data,
            ..key(KEY_DOWN, keycode)
        };
        let Tapped::Input { input, .. } = read(raw) else {
            panic!("{what} is input");
        };
        assert_eq!(policy.judge(input), verdict, "{what}");
    }
}

#[test]
fn every_event_type_reads_as_what_it_does() {
    let button = |kind, button| RawEvent {
        kind,
        button,
        ..RawEvent::default()
    };
    let press = |held, repeats| Act::Press { held, repeats };
    for (raw, expected) in [
        (key(KEY_DOWN, A), press(Held::Key(A), false)),
        (repeat(A), press(Held::Key(A), true)),
        (key(KEY_UP, A), Act::Release(Held::Key(A))),
        (button(1, 0), press(Held::Button(0), false)),
        (button(2, 0), Act::Release(Held::Button(0))),
        (button(3, 1), press(Held::Button(1), false)),
        (button(4, 1), Act::Release(Held::Button(1))),
        (button(25, 4), press(Held::Button(4), false)),
        (button(26, 4), Act::Release(Held::Button(4))),
        (button(5, 0), Act::Move),
        (button(6, 0), Act::Move),
        (button(7, 1), Act::Move),
        (button(27, 4), Act::Move),
        (button(23, 0), Act::Move),
        (button(22, 0), Act::Scroll),
    ] {
        assert_eq!(act(raw), expected, "{raw:?}");
        assert!(matches!(
            read(by_engine(raw)),
            Tapped::Input { input, .. } if input.tag == Some(TAG) && input.kind == InputKind::Other
        ));
    }
}

#[test]
fn a_modifier_is_told_from_its_twin_and_from_its_release() {
    for (what, keycode, flags, is_down) in [
        ("left shift", 56, 0x2_0002, true),
        ("left shift up", 56, 0, false),
        ("right shift up while left is down", 60, 0x2_0002, false),
        ("shift without its own bits", 60, 0x2_0000, true),
        ("left control", 59, 0x4_0001, true),
        ("right control up while left is down", 62, 0x4_0001, false),
        ("right command", 54, 0x10_0010, true),
        ("left command up while right is down", 55, 0x10_0010, false),
        ("right option", 61, 0x8_0040, true),
        ("left option up while right is down", 58, 0x8_0040, false),
        ("fn", 63, 0x80_0000, true),
        ("fn up with shift down", 63, 0x2_0002, false),
        ("caps lock turning off", 57, 0, true),
    ] {
        let raw = RawEvent {
            flags,
            ..key(FLAGS_CHANGED, keycode)
        };
        let held = Held::Key(keycode);
        let expected = if is_down {
            Act::Press {
                held,
                repeats: false,
            }
        } else {
            Act::Release(held)
        };
        assert_eq!(act(raw), expected, "{what}");
    }
}
