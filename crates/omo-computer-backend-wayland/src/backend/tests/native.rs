//! Native sway exposes reads only, even to a caller using the Backend directly.
use super::super::{command::ProcessRunner, seat::Native};
use super::*;
use crate::screens::Screens;
use crate::sway::SwaySocket;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;

#[test]
fn native_reads_offer_neither_injectable_stops_nor_input() {
    let (ours, theirs) = UnixStream::pair().unwrap();
    let _compositor = Compositor::start(theirs, vec![LEFT], true);
    let link = Arc::new(Link::new().unwrap());
    let ipc = Arc::new(SwaySocket::new(Path::new("unused"), &ours).unwrap());
    let screens = Arc::new(Screens::connect(ours, &link).unwrap());
    let service = Service::Sway(Native {
        ipc,
        runner: ProcessRunner("unused".into()),
        grim: false,
    });
    let mut backend = WaylandBackend::with(
        Some(Seat {
            link,
            service,
            screens,
        }),
        None,
        None,
    );
    let caps = backend.capabilities();
    assert_eq!(
        backend.stop_listener().err(),
        Some(Refusal::new(
            EngineCode::StopPathUnavailable,
            Reason::NoListener
        ))
    );
    assert_eq!(
        caps.stop_path.kind,
        omo_computer_core::capabilities::StopPathKind::None
    );
    assert_eq!(caps.stop_path.listener, "none");
    assert!(caps.input_modes.is_empty() && caps.delivery_modes.is_empty());
    assert_eq!(backend.set_stop_chord(None), Err(DEAF));
    let input = TaggedInput {
        event: InputEvent::Button {
            button: Button::Left,
            down: true,
        },
        tag: 1,
    };
    for (route, reason) in [
        (Route::ForegroundHid, NO_INPUT),
        (
            Route::BackgroundPid {
                pid: std::process::id(),
            },
            NO_TARGETING,
        ),
    ] {
        assert_eq!(
            backend.post_input(&input, route.clone()),
            Err(reason.clone())
        );
        let text = backend.post_text("test", route, 1, &mut |_| false);
        assert_eq!((text.sent, text.refusal), (0, Some(reason)));
    }
}
