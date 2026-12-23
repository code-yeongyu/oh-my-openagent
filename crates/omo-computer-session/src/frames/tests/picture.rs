//! The pixels a capture hands out: scaled to the caller's caps with clicks still landing where they
//! were read, bounded in bytes, and kept back while the desktop takes secret input.

use image::GenericImageView;
use omo_computer_core::frame::reply_budget;
use omo_computer_core::hello::Limits;
use omo_computer_core::results::CaptureReply;
use serde_json::{json, Value};

use super::helpers::{click, fake, moves_to, object_session, params};
use crate::Session;

fn capture(session: &mut Session, call: Value) -> Value {
    match session.capture(params(call)).expect("a frame") {
        CaptureReply::Object(frame) => serde_json::to_value(*frame).expect("JSON"),
        other @ CaptureReply::Legacy(_) => panic!("an object reply, got {other:?}"),
    }
}

/// The size of the picture as a reader of the reply decodes it.
fn decoded(frame: &Value) -> (String, (u32, u32), usize) {
    let text = frame["image"]["data"].as_str().expect("pixels").as_bytes();
    let digit = |byte: u8| match byte {
        b'A'..=b'Z' => byte - b'A',
        b'a'..=b'z' => byte - b'a' + 26,
        b'0'..=b'9' => byte - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let mut bytes = Vec::new();
    for group in text.chunks(4) {
        let digits: Vec<u8> = group
            .iter()
            .filter(|b| **b != b'=')
            .map(|b| digit(*b))
            .collect();
        let word = digits
            .iter()
            .fold(0_u32, |word, six| word << 6 | u32::from(*six));
        let word = word << (6 * (4 - digits.len()));
        bytes.extend(&word.to_be_bytes()[1..digits.len()]);
    }
    let size = image::load_from_memory(&bytes)
        .expect("an image")
        .dimensions();
    let mime = frame["image"]["mime"].as_str().expect("a type").to_owned();
    (mime, size, text.len())
}

#[test]
fn a_frame_is_scaled_to_its_caps_and_clicks_map_through_the_scaled_one() {
    let (backend, sink) = fake(&json!({}));
    let mut session = object_session(backend);
    for (caps, size) in [
        (json!({}), (800, 600)),
        (json!({"maxWidth": 1280, "maxHeight": 896}), (800, 600)),
        (json!({"maxWidth": 400, "maxHeight": 896}), (400, 300)),
        (json!({"maxWidth": 1280, "maxHeight": 150}), (200, 150)),
    ] {
        let frame = capture(&mut session, json!({"target": "101", "caps": caps}));
        assert_eq!(
            (&frame["width"], &frame["height"]),
            (&json!(size.0), &json!(size.1))
        );
        assert_eq!(frame["scale"], json!(f64::from(size.0) / 800.0));
        let (mime, pixels, _) = decoded(&frame);
        assert_eq!((mime.as_str(), pixels), ("image/png", size), "{caps}");
    }
    // Half of the last frame is half of the window, whose corner is at (100, 120).
    click(&mut session, json!({"target": "101", "x": 100, "y": 75})).expect("sent");
    assert_eq!(moves_to(&sink, 500.0, 420.0), 1, "{:?}", sink.lines());
    let none = session.capture(params(json!({"target": "101", "caps": {"maxWidth": 0}})));
    assert_eq!(none.expect_err("no size").code.wire(), "InvalidTarget");
}

/// The fake writes one byte a pixel and does not compress. Display 2 is over every inline budget; the
/// large window is within the one of a frame, and only its text would not fit in a reply.
#[test]
fn a_frame_over_the_reply_goes_out_as_jpeg() {
    let large = json!({"windows": [{
        "id": "101", "title": "Large", "app": "Notes", "pid": 4242, "focused": true,
        "x": 0, "y": 0, "width": 2500, "height": 1600, "elevated": null
    }]});
    for (extra, target, pixels) in [
        (json!({}), "display:2", (2880, 1800)),
        (large, "101", (2500, 1600)),
    ] {
        let mut session = object_session(fake(&extra).0);
        let frame = capture(&mut session, json!({"target": target}));
        let (mime, size, length) = decoded(&frame);
        assert_eq!((mime.as_str(), size), ("image/jpeg", pixels), "{target}");
        assert!(frame.get("path").is_none());
        assert!(length <= 4 * 1024 * 1024);
    }
    let budget = reply_budget(Limits::local().max_response_bytes);
    assert!(budget.div_ceil(3) * 4 < u64::from(Limits::local().max_response_bytes));
}

#[test]
fn a_frame_over_every_step_is_a_file_and_no_picture() {
    let root = tempfile::tempdir().expect("tempdir");
    let roots = omo_computer_core::paths::Roots {
        state: root.path().to_owned(),
        runtime: root.path().to_owned(),
    };
    let mut session = Session::for_roots(Box::new(fake(&json!({})).0), &roots);
    session
        .open(params(json!({"reportMode": "object"})))
        .expect("open");
    let frame = capture(
        &mut session,
        json!({"target": "101", "caps": {"maxBytes": 1}}),
    );
    assert!(frame.get("image").is_none());
    let path = frame["path"].as_str().expect("a file");
    assert_eq!(image::open(path).expect("a PNG").dimensions(), (800, 600));
}

#[test]
fn a_picture_written_to_a_file_sweeps_the_ones_past_the_users_limit() {
    let root = tempfile::tempdir().expect("tempdir");
    let roots = omo_computer_core::paths::Roots {
        state: root.path().to_owned(),
        runtime: root.path().to_owned(),
    };
    let mut session = Session::for_roots(Box::new(fake(&json!({})).0), &roots);
    let gc = json!({"stale_ms": 600_000, "scan_interval_ms": 0});
    session
        .open(params(
            json!({"reportMode": "object", "settings": {"screenshot_gc": gc}}),
        ))
        .expect("open");
    let store = session.artifacts().expect("an artifact dir");
    let old = store.record("aa", "png", b"x", 0).expect("written");
    let hour_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    std::fs::File::options()
        .write(true)
        .open(&old)
        .and_then(|file| file.set_modified(hour_ago))
        .expect("aged");
    let frame = capture(
        &mut session,
        json!({"target": "101", "caps": {"maxBytes": 1}}),
    );
    assert!(!old.exists(), "older than ten minutes");
    let new = frame["path"].as_str().expect("a file");
    assert!(std::path::Path::new(new).exists(), "the new one stays");
}

#[test]
fn secret_input_and_a_locked_screen_keep_the_pixels_back_and_not_the_frame() {
    let secure = "secure_input_active";
    for (state, marks, reason) in [
        (secure, [(0, true), (5, true)], "secure_input"),
        ("screen_locked", [(0, true), (5, true)], "screen_locked"),
        // It begins or ends while the pixels are taken, which is 10 ms.
        (secure, [(0, false), (5, true)], "secure_input"),
        (secure, [(0, true), (5, false)], "secure_input"),
    ] {
        let timeline = marks.map(|(at, active)| {
            let mut mark = json!({ "t_ms": at });
            mark[state] = json!(active);
            mark
        });
        let (backend, _) = fake(&json!({
            "session_timeline": timeline,
            "delay_ms": {"capture": 10}
        }));
        let mut session = object_session(backend);
        let frame = capture(
            &mut session,
            json!({"target": "101", "caps": {"maxBytes": 1}}),
        );
        assert_eq!(frame["imageWithheld"], reason);
        assert!(
            frame.get("image").is_none() && frame.get("path").is_none(),
            "{frame}"
        );
        assert_eq!(
            (&frame["width"], &frame["height"]),
            (&json!(800), &json!(600))
        );
        assert!(frame["frameId"].is_string());
    }
}
