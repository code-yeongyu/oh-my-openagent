//! Pictures through the portal.

use image::{Rgba, RgbaImage};

use super::*;
use crate::portal::shortcuts::STOP;

const ELSE: Rgba<u8> = Rgba([1, 2, 3, 0xff]);
const BORDER: Rgba<u8> = Rgba([0x15, 0x5d, 0xfc, 0xff]);
const OPTIONS: CaptureOptions = CaptureOptions {
    cursor: true,
    crosshair: None,
    region: None,
};

fn picture(edge: Rgba<u8>) -> Vec<u8> {
    let image = RgbaImage::from_fn(
        28,
        10,
        |_, y| if y == 0 { edge } else { Rgba([9, 9, 9, 255]) },
    );
    let mut png = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut png, image::ImageFormat::Png)
        .expect("png");
    png.into_inner()
}

fn rig_showing(edge: Rgba<u8>, screenshot: Answer) -> Rig {
    let script = Script {
        picture: picture(edge),
        screenshot,
        ..Script::default()
    };
    rig_with(script, true)
}

#[test]
fn a_picture_is_the_whole_desktop_and_its_file_does_not_stay() {
    let mut rig = rig_showing(BORDER, Answer::Yes);
    let frame = rig.backend.capture(&Target::Desktop, &OPTIONS);
    let frame = frame.expect("a picture; without a border up nothing in it is ours");
    assert_eq!((frame.width, frame.height), (28, 10));
    assert_eq!(frame.route, Some(CaptureRoute::ScreenshotPortal));
    let call = rig.calls().pop().expect("a call");
    let file = call.strip_prefix("Screenshot ").expect("a picture");
    assert!(!Path::new(file).exists());
}

#[test]
fn a_picture_the_portal_cannot_take_is_refused_unasked() {
    let mut rig = rig();
    let refused = Refusal::new(EngineCode::CaptureUnavailable, Reason::CaptureUnsupported);
    for target in [
        Target::Window(NOTES.to_owned()),
        Target::Display("DP-1".to_owned()),
    ] {
        let taken = rig.backend.capture(&target, &OPTIONS);
        assert_eq!(taken, Err(refused.clone()), "{target:?}");
    }
    assert_eq!(rig.count("Screenshot"), 0);
    let mut none = rig_showing(ELSE, Answer::Absent);
    let taken = none.backend.capture(&Target::Desktop, &OPTIONS);
    assert_eq!(taken, Err(refused));
    let mut denied = rig_showing(ELSE, Answer::No);
    let taken = denied.backend.capture(&Target::Desktop, &OPTIONS);
    assert_eq!(taken, Err(Refusal::bare(EngineCode::PermissionDenied)));
}

#[test]
fn the_border_is_down_for_a_picture_and_back_after_it() {
    let mut rig = rig_showing(ELSE, Answer::Yes);
    rig.show_border();
    assert!(rig.backend.capture(&Target::Desktop, &OPTIONS).is_ok());
    let glass = rig.compositor.glass.lock();
    assert_eq!((glass.cleared, glass.marks.len(), glass.most), (1, 8, 8));
}

#[test]
fn a_picture_that_still_shows_the_border_is_refused() {
    let mut rig = rig_showing(BORDER, Answer::Yes);
    rig.show_border();
    let untrusted = Refusal::new(EngineCode::CaptureFailed, Reason::UntrustedPixels);
    let taken = rig.backend.capture(&Target::Desktop, &OPTIONS);
    assert_eq!(taken, Err(untrusted));
}

#[test]
fn the_stop_chord_ends_a_picture_the_portal_still_asks_about() {
    let mut rig = rig_showing(ELSE, Answer::Silent);
    rig.arm();
    let (backend, portal) = (&mut rig.backend, &rig.portal);
    let taken = std::thread::scope(|scope| {
        let asking = scope.spawn(|| backend.capture(&Target::Desktop, &OPTIONS));
        drop(
            portal
                .desk
                .wait("the dialog", |desk| !desk.waiting.is_empty()),
        );
        portal.press(STOP);
        asking.join().expect("answered")
    });
    assert_eq!(taken, Err(Refusal::bare(EngineCode::UserIntervened)));
    assert!(
        portal.desk.lock().waiting.is_empty(),
        "the dialog is taken back"
    );
}

#[test]
fn a_portal_that_is_started_again_takes_pictures() {
    let mut rig = rig_showing(ELSE, Answer::Yes);
    assert!(rig.backend.capture(&Target::Desktop, &OPTIONS).is_ok());
    rig.restart_portal(Script {
        picture: picture(ELSE),
        ..Script::default()
    });
    assert!(rig.backend.capabilities().capture.available);
    assert!(rig.backend.capture(&Target::Desktop, &OPTIONS).is_ok());
}
