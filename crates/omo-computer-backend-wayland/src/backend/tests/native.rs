//! Native sway exposes reads only, even to a caller using the Backend directly.
use super::super::{command::ProcessRunner, seat::Native};
use super::*;
use crate::screens::Screens;
use crate::sway::SwaySocket;
use omo_computer_core::backend::InputEvent;
use omo_computer_core::params::Button;

fn native(path: &Path) -> (WaylandBackend, Compositor) {
    let (ours, theirs) = UnixStream::pair().unwrap();
    let compositor = Compositor::start(theirs, vec![LEFT, RIGHT], true);
    let link = Arc::new(Link::new().unwrap());
    let ipc = Arc::new(SwaySocket::new(path, &ours).unwrap());
    let screens = Arc::new(Screens::connect(ours, &link).unwrap());
    let service = Service::Sway(Native {
        ipc,
        runner: ProcessRunner("unused".into()),
        grim: false,
    });
    let backend = WaylandBackend::with(
        Some(Seat {
            link,
            service,
            screens,
        }),
        None,
        None,
    );
    (backend, compositor)
}

#[test]
fn native_reads_offer_neither_injectable_stops_nor_input() {
    let (mut backend, _compositor) = native(Path::new("unused"));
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

#[test]
fn active_display_distinguishes_failed_listing_from_no_focus() {
    use omo_computer_core::frame::DisplaySelector;
    use omo_computer_session::Session;
    use std::io::{Read, Write};
    use std::os::unix::net::UnixListener;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ipc");
    let (backend, _compositor) = native(&path);
    let mut session = Session::new(Box::new(backend));
    let active = DisplaySelector::Active;
    assert_eq!(
        session.display_plan(&active).unwrap_err(),
        Refusal::bare(EngineCode::CaptureFailed)
    );
    let listener = UnixListener::bind(&path).unwrap();
    let server = std::thread::spawn(move || {
        crate::deadline::Deadline::start()
            .wait(&listener, rustix::event::PollFlags::IN)
            .unwrap();
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut header = [0; 14];
        socket.read_exact(&mut header).unwrap();
        let tree = crate::peers::sway::TREE_JSON.replace("\"focused\": true", "\"focused\": false");
        header[6..10].copy_from_slice(&(tree.len() as u32).to_le_bytes());
        socket.write_all(&header).unwrap();
        socket.write_all(tree.as_bytes()).unwrap();
    });
    let plan = session.display_plan(&active).unwrap();
    server.join().unwrap();
    assert_eq!(plan.shown[0].id, LEFT.name);
}
