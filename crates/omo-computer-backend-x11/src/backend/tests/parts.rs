//! The parts beside capture, assembled.

use super::*;
use crate::mark::{CursorMark, Mark};
use omo_computer_core::capabilities::DeafReason;
use omo_computer_core::params::Point;

/// One listed window owned by this test's own process, with a button window inside it.
fn desktop(resources: &str) -> (X11Backend<FakeX>, FakeInput, FakeRaw) {
    desktop_on(FakeX::single(1000, 800).with_resources(resources))
}

fn desktop_on(server: FakeX) -> (X11Backend<FakeX>, FakeInput, FakeRaw) {
    let rect = PixelRect {
        x: 300,
        y: 200,
        width: 200,
        height: 100,
    };
    let server = server.with_window(TARGET, rect, GREEN);
    let (input, raw) = (FakeInput::tk(), FakeRaw::new());
    for owner in input.scene().clients.values_mut() {
        *owner = ClientProcess::read(std::process::id());
    }
    let parts = Parts {
        pointer: Some(BackgroundPointer::new(Box::new(input.clone()))),
        raw: Some(raw.opener()),
        watch: Some(RefCell::new(UserWatch::new(raw.opener()))),
        ..Parts::default()
    };
    (
        X11Backend::with(Some(X11Capture::new(server, None)), parts),
        input,
        raw,
    )
}

fn post(backend: &mut X11Backend<FakeX>, event: InputEvent) -> BackendResult<Delivered> {
    let route = Route::BackgroundWindow {
        window: TARGET.to_string(),
    };
    backend.post_input(&TaggedInput { event, tag: 1 }, route)
}

#[test]
fn a_listed_window_is_clicked_at_the_pixel_its_logical_point_names() {
    for (resources, logical) in [
        ("Xft.dpi: 96\n", (341.0, 217.0)),
        ("Xft.dpi: 192\n", (170.5, 108.5)),
    ] {
        let (mut backend, input, _) = desktop(resources);
        let aim = InputEvent::PointerMove(Point {
            x: logical.0,
            y: logical.1,
        });
        assert_eq!(
            post(&mut backend, aim.clone()),
            Err(Refusal::bare(EngineCode::WindowNotFound)),
            "not listed"
        );
        let listed = backend.windows(&WindowFilter::default()).expect("windows");
        assert_eq!(listed.windows[0].id, TARGET.to_string());
        for event in [
            aim,
            InputEvent::Button {
                button: Button::Left,
                down: true,
            },
            InputEvent::Button {
                button: Button::Left,
                down: false,
            },
        ] {
            post(&mut backend, event).expect("taken");
        }
        let root = input.scene().clicks[0].root;
        assert_eq!((root.x, root.y), (341, 217), "{resources}");
    }
}

fn click(backend: &mut X11Backend<FakeX>) -> BackendResult<Delivered> {
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    let aim = Point { x: 341.0, y: 217.0 };
    post(backend, InputEvent::PointerMove(aim))?;
    post(backend, button(true))?;
    post(backend, button(false))
}

#[test]
fn no_click_is_sent_or_offered_while_nobody_hears_the_user() {
    type Lose = fn(&mut X11Backend<FakeX>, &FakeRaw);
    let losses: [(&str, Lose); 3] = [
        ("lost", |_, raw| raw.script().lost = true),
        ("never opened", |backend, _| {
            let none = || Err(XError("no XInput extension".into()));
            backend.parts.watch = Some(RefCell::new(UserWatch::new(Box::new(none))));
        }),
        ("absent", |backend, _| backend.parts.watch = None),
    ];
    let deaf = Refusal::new(EngineCode::BackgroundUnavailable, Reason::Deaf);
    for (loss, lose) in losses {
        let (mut backend, input, raw) = desktop("");
        backend.windows(&WindowFilter::default()).expect("windows");
        click(&mut backend).expect("heard");
        lose(&mut backend, &raw);
        assert_eq!(click(&mut backend), Err(deaf.clone()), "{loss}");
        assert_eq!(input.scene().clicks.len(), 1, "{loss}");
        let capabilities = backend.capabilities();
        assert!(!capabilities.background_window_input, "{loss}");
        assert!(capabilities.delivery_modes.is_empty(), "{loss}");
        assert_eq!(capabilities.window_input.reason.as_deref(), Some("deaf"));
    }
}

/// The session looked at the user before the gap, so the click that meets it stays unsent too.
#[test]
fn a_gap_in_the_middle_of_a_click_ends_it_and_the_next_one_goes_out() {
    let (mut backend, input, raw) = desktop("");
    backend.windows(&WindowFilter::default()).expect("windows");
    let aim = Point { x: 341.0, y: 217.0 };
    post(&mut backend, InputEvent::PointerMove(aim)).expect("aimed");
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    post(&mut backend, button(true)).expect("held back");
    raw.script().lost = true;
    post(&mut backend, button(false)).expect_err("unheard");
    raw.script().lost = false;
    assert!(input.scene().clicks.is_empty());
    assert!(backend.capabilities().background_window_input);
    click(&mut backend).expect("heard again");
    assert_eq!(input.scene().clicks.len(), 1);
}

#[test]
fn only_background_pointer_input_is_advertised_and_no_lease_can_start() {
    let (mut backend, _, _) = desktop("");
    let capabilities = backend.capabilities();
    assert_eq!(capabilities.delivery_modes, [DeliveryMode::Background]);
    assert_eq!(capabilities.input_modes, [InputMode::Pointer]);
    assert_eq!(capabilities.background_reach, BackgroundReach::PointerOnly);
    assert!(!capabilities.observe, "no accessibility bus was given");
    assert!(
        backend.foreground().is_none()
            && backend.presence().is_none()
            && backend.ax_reader().is_none()
    );
    let input = TaggedInput {
        event: InputEvent::Text("a".into()),
        tag: 1,
    };
    let refused = Refusal::new(EngineCode::Internal, Reason::InputUnsupported);
    assert_eq!(
        backend.post_input(&input, Route::ForegroundHid),
        Err(refused)
    );
}

#[test]
fn the_configured_chord_is_the_one_that_stops() {
    let (mut backend, _, raw) = desktop("");
    backend.set_stop_chord(Some("ctrl+a")).expect("armed");
    let mut listener = backend.stop_listener().expect("listener");
    raw.keys(KEYBOARD, &[CTRL, ALT, SHIFT, ESCAPE], true);
    assert_eq!(listener.poll_stop(), Ok(false));
    raw.keys(KEYBOARD, &[LETTER], true);
    assert_eq!(listener.poll_stop(), Ok(true));
    assert_eq!(
        backend.set_stop_chord(Some("a")),
        Err(DEAF),
        "a bare key would stop on typing"
    );
}

#[test]
fn a_display_without_raw_events_is_deaf_and_a_missing_display_has_no_listener() {
    let (mut backend, _, _) = desktop("");
    backend.parts.raw = Some(Box::new(|| Err(XError("no XInput extension".into()))));
    assert_eq!(backend.stop_listener().err(), Some(DEAF));
    let none = Refusal::new(EngineCode::StopPathUnavailable, Reason::NoListener);
    assert_eq!(
        X11Backend::from_env(None, None, None).stop_listener().err(),
        Some(none)
    );
}

/// Its compositor passes Xwayland the keys typed into Xwayland's own windows alone, so a stop chord
/// typed anywhere else would go unheard.
#[test]
fn on_xwayland_the_listener_is_deaf_no_input_is_offered_and_reads_go_on() {
    let named = |names: &[&str]| Some(names.iter().map(|name| (*name).to_owned()).collect());
    for (extension, outputs) in [
        (true, named(&["DP-1"])),
        (false, named(&["XWAYLAND0"])),
        (false, named(&["DP-1", "XWAYLAND1"])),
        (false, None),
    ] {
        let mut server = FakeX::single(1000, 800);
        (server.xwayland_extension, server.outputs) = (extension, outputs.clone());
        let (mut backend, input, raw) = desktop_on(server);
        raw.script().fronts = [Some(100)].into();
        assert_eq!(backend.stop_listener().err(), Some(DEAF), "{outputs:?}");

        let capabilities = backend.capabilities();
        assert!(capabilities.delivery_modes.is_empty() && capabilities.input_modes.is_empty());
        assert!(!capabilities.background_window_input);
        assert_eq!(capabilities.window_input.reason.as_deref(), Some("deaf"));
        assert!(capabilities.stop_path.deaf);
        assert_eq!(
            capabilities.stop_path.deaf_reason,
            Some(DeafReason::Xi2RawUnavailable)
        );
        assert_eq!(backend.frontmost_pid(), None, "the watch is as deaf");

        let windows = backend.windows(&WindowFilter::default()).expect("windows");
        assert_eq!(windows.windows.len(), 1);
        backend
            .capture(&Target::Window(TARGET.to_string()), &options())
            .expect("a picture");
        let aim = InputEvent::PointerMove(Point { x: 341.0, y: 217.0 });
        post(&mut backend, aim).expect_err("no input");
        assert!(input.scene().clicks.is_empty());
    }
}

#[test]
fn a_target_whose_process_ended_reads_as_exited() {
    let (mut backend, _, _) = desktop("");
    backend.windows(&WindowFilter::default()).expect("windows");
    let window = TARGET.to_string();
    assert_eq!(backend.target_liveness(&window), None);
    let mut child = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .expect("child");
    let process = ClientProcess::read(child.id());
    backend.listed.insert(
        TARGET,
        crate::input::ListedWindow {
            process,
            scale: 1.0,
        },
    );
    assert_eq!(backend.target_liveness(&window), None);
    child.kill().expect("killed");
    child.wait().expect("reaped");
    let liveness = backend.target_liveness(&window).expect("exited");
    assert_eq!(liveness.pid, child.id());
    assert_ne!(process, OWNER);
}

#[test]
fn a_changed_display_layout_is_one_epoch_change() {
    let (mut backend, _, _) = desktop("Xft.dpi: 96\n");
    assert_eq!(
        backend.epoch_source().next_change(),
        Ok(None),
        "the first reading is the base"
    );
    assert_eq!(backend.epoch_source().next_change(), Ok(None));
    let scaled = FakeX::single(1000, 800).with_resources("Xft.dpi: 192\n");
    backend.capture = Some(X11Capture::new(scaled, None));
    let mut source = backend.epoch_source();
    assert_eq!(
        source.next_change(),
        Ok(Some(EpochChange {
            reason: "display".into()
        }))
    );
    assert_eq!(source.next_change(), Ok(None));
    assert_eq!(backend.epoch_source().next_change(), Ok(None));
}

/// Paints nothing; counts how often the arrow is taken down.
#[derive(Clone, Default)]
struct CountedMark(std::sync::Arc<std::sync::atomic::AtomicU32>);

impl MarkServer for CountedMark {
    fn show(&mut self, _mark: &Mark) -> Result<(), XError> {
        Ok(())
    }

    fn hide(&mut self) -> Result<(), XError> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

#[test]
fn the_cursor_is_taken_down_only_for_a_read_of_the_screen() {
    let (mut backend, _, _) = desktop("Xft.dpi: 192\n");
    let mark = CountedMark::default();
    backend.parts.mark = Some(CursorMark::new(Box::new(mark.clone())));
    let hides = || mark.0.load(std::sync::atomic::Ordering::SeqCst);
    let outside = Refusal::new(EngineCode::InvalidCoordinateFrame, Reason::OutsideFrame);
    assert_eq!(
        backend.draw_cursor(Point { x: 501.0, y: 10.0 }, 0),
        Err(outside),
        "1000 pixels are 500 points"
    );
    backend
        .draw_cursor(Point { x: 160.0, y: 110.0 }, 0)
        .expect("drawn");
    backend
        .capture(&Target::Window(TARGET.to_string()), &options())
        .expect("window");
    assert_eq!(hides(), 0);
    backend
        .capture(&Target::Desktop, &options())
        .expect("desktop");
    assert_eq!(hides(), 1);
    backend.clear_cursor().expect("cleared");
    backend
        .capture(&Target::Desktop, &options())
        .expect("desktop");
    assert_eq!(hides(), 2, "one for clearing, none for the read after it");
}
