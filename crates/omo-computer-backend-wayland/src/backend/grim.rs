//! grim capture: wlr-screencopy through the subprocess seam, one `grim -o` per display
//! composited at the composite's scale, and a `-g` region cropped out of the layout for a
//! window (whatever covers it shows), decoded from the PNG it writes to stdout.

mod grid;
#[cfg(test)]
mod matrix;
use grid::Grid;
use std::io::Write as _;

use image::{imageops, Rgba, RgbaImage};
use omo_computer_core::backend::{BackendResult, CaptureOptions, Refusal, Target};
use omo_computer_core::capabilities::CaptureRoute;
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::frame::{composite, draw_crosshair, Composite, DisplaySelector};

use omo_computer_core::observation::CursorMode;

#[cfg(test)]
use super::capture::png;
use crate::backend::command::CommandRunner;
use crate::sway::{SwayIpc, SwayNode};
use omo_computer_core::results::DisplayInfo;
use std::io;

const GRIM: &str = "grim";

/// One captured frame with the annotations the report carries.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CapturedFrame {
    pub(crate) image: RgbaImage,
    pub(crate) route: CaptureRoute,
    /// Windows covering the target may show in the pixels.
    pub(crate) occluders_visible: bool,
    pub(crate) cursor: CursorMode,
}

/// The refusal a failed grim run or an undecodable PNG reads as.
pub(crate) fn failed(error: &impl std::fmt::Display) -> Refusal {
    let _ = writeln!(
        std::io::stderr(),
        "omo-computer-backend-wayland: grim: {error}"
    );
    Refusal::bare(EngineCode::CaptureFailed)
}

/// Probe a logical pixel inside an output, not the layout origin (which may be empty).
pub(super) fn probe(runner: &mut dyn CommandRunner, output: &DisplayInfo) -> io::Result<()> {
    let region = crate::sway::Rect {
        x: output.bounds.x as i32,
        y: output.bounds.y as i32,
        width: 1,
        height: 1,
    };
    capture_region(runner, &region, false).map(|_| ())
}

/// Captures `target`: every selected display composited at the composite's scale, or the
/// window's compositor rect cropped out of the layout.
///
/// # Errors
/// `WindowNotFound` for an unknown window id, `InvalidTarget` for an unknown display,
/// `CaptureFailed` when grim cannot run or the compositor refuses.
pub(crate) fn capture(
    runner: &mut dyn CommandRunner,
    ipc: &dyn SwayIpc,
    displays: &[DisplayInfo],
    target: &Target,
    options: &CaptureOptions,
    plan: Option<&mut Composite>,
) -> BackendResult<CapturedFrame> {
    let (mut frame, grid) = match target {
        Target::Window(id) => window_frame(runner, ipc, id, options)?,
        Target::Desktop | Target::Display(_) => {
            let mut local;
            let plan = if let Some(plan) = plan {
                plan
            } else {
                let selector = if let Target::Display(id) = target {
                    DisplaySelector::Id(id.clone())
                } else {
                    DisplaySelector::All
                };
                local = composite(displays, &selector, None)
                    .ok_or(Refusal::bare(EngineCode::InvalidTarget))?;
                &mut local
            };
            displays_frame(runner, plan, options)?
        }
    };
    if let Some(region) = options.region {
        let (x, y, w, h) = grid.rect(&region)?;
        if x + w > frame.image.width() || y + h > frame.image.height() {
            return Err(Refusal::bare(EngineCode::CaptureFailed));
        }
        frame.image = imageops::crop_imm(&frame.image, x, y, w, h).to_image();
    }
    // Crosshairs use the final frame's pixel space. The OS cursor is already in
    // grim's pixels and follows the same translation and resampling as its output.
    if let Some(at) = options.crosshair {
        draw_crosshair(at, frame.image.dimensions(), |x, y, pixel| {
            frame.image.put_pixel(x, y, Rgba(pixel));
        });
    }
    Ok(frame)
}

fn capture_png(
    runner: &mut dyn CommandRunner,
    args: &[String],
    cursor: bool,
) -> Result<RgbaImage, io::Error> {
    let mut all = Vec::from(["-t".to_owned(), "png".to_owned()]);
    if cursor {
        all.push("-c".to_owned());
    }
    all.extend_from_slice(args);
    all.push("-".to_owned());
    let png = runner.run(GRIM, &all)?;
    image::load_from_memory(&png)
        .map(|image| image.to_rgba8())
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn capture_output(
    runner: &mut dyn CommandRunner,
    name: &str,
    cursor: bool,
) -> Result<RgbaImage, io::Error> {
    capture_png(runner, &["-o".to_owned(), name.to_owned()], cursor)
}

fn capture_region(
    runner: &mut dyn CommandRunner,
    region: &crate::sway::Rect,
    cursor: bool,
) -> io::Result<RgbaImage> {
    capture_png(runner, &["-g".to_owned(), region.grim_geometry()], cursor)
}

fn displays_frame(
    runner: &mut dyn CommandRunner,
    plan: &mut Composite,
    options: &CaptureOptions,
) -> BackendResult<(CapturedFrame, Grid)> {
    let failed_capture = Refusal::bare(EngineCode::CaptureFailed);
    let reference = plan
        .shown
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.scale.total_cmp(&b.scale))
        .map(|(index, _)| index)
        .ok_or(failed_capture)?;
    let first = capture_output(runner, &plan.shown[reference].id, options.cursor)
        .map_err(|e| failed(&e))?;
    let grid = Grid::new(&plan.shown[reference].bounds, first.dimensions()).layout(plan)?;
    let canvas = if plan.shown.len() == 1 {
        first
    } else {
        let mut first = Some(first);
        let mut canvas = RgbaImage::new(plan.width, plan.height);
        // Keep the compositor's paint order, even if the reference was read first.
        for (index, (shown, region)) in plan.shown.iter().zip(&plan.regions).enumerate() {
            let shot = if index == reference {
                first.take().expect("one reference")
            } else {
                capture_output(runner, &shown.id, options.cursor).map_err(|e| failed(&e))?
            };
            let (x, y, w, h) = grid.rect(&region.logical)?;
            // Only mixed density or a fractional shared boundary requires resampling.
            let image = if shot.dimensions() == (w, h) {
                shot
            } else {
                imageops::resize(&shot, w, h, imageops::FilterType::Triangle)
            };
            imageops::replace(&mut canvas, &image, i64::from(x), i64::from(y));
        }
        canvas
    };
    let frame = CapturedFrame {
        image: canvas,
        route: CaptureRoute::Composite,
        occluders_visible: false,
        cursor: if options.cursor {
            CursorMode::Os
        } else {
            CursorMode::None
        },
    };
    Ok((frame, grid))
}

fn window_frame(
    runner: &mut dyn CommandRunner,
    ipc: &dyn SwayIpc,
    id: &str,
    options: &CaptureOptions,
) -> BackendResult<(CapturedFrame, Grid)> {
    let tree = crate::sway::tree(ipc)?;
    let node: &SwayNode = tree
        .find(id)
        .ok_or_else(|| Refusal::bare(EngineCode::WindowNotFound))?;
    if node.visible == Some(false) {
        return Err(Refusal::new(
            EngineCode::CaptureUnavailable,
            Reason::Minimized,
        ));
    }
    if node.visible.is_none() || node.rect.width <= 0 || node.rect.height <= 0 {
        return Err(Refusal::new(
            EngineCode::CaptureUnavailable,
            Reason::Unmapped,
        ));
    }
    let shot =
        capture_region(runner, &node.rect, options.cursor).map_err(|error| failed(&error))?;
    // A workspace change during screencopy must not return the replacement pixels.
    let after = crate::sway::tree(ipc)?;
    if !after
        .find(id)
        .is_some_and(|w| w.visible == Some(true) && w.rect == node.rect && w.pid == node.pid)
    {
        return Err(Refusal::new(
            EngineCode::CaptureFailed,
            Reason::GeometryChanged,
        ));
    }
    let bounds = node.rect.logical();
    let grid = Grid::new(&bounds, shot.dimensions());
    let frame = CapturedFrame {
        image: shot,
        route: CaptureRoute::ScreencastCrop,
        occluders_visible: true,
        cursor: if options.cursor {
            CursorMode::Os
        } else {
            CursorMode::None
        },
    };
    Ok((frame, grid))
}

#[cfg(test)]
mod tests {
    use omo_computer_core::frame::CROSSHAIR_GRAY;
    use omo_computer_core::listing::Rect;
    use omo_computer_core::params::Point;

    use super::*;
    fn display(id: &str, x: f64, w: f64, h: f64, scale: f64) -> DisplayInfo {
        DisplayInfo {
            id: id.into(),
            bounds: Rect {
                x,
                y: 0.,
                width: w,
                height: h,
            },
            scale,
            primary: x == 0.,
            truncated: None,
        }
    }
    fn capture(
        r: &mut FakeRunner,
        ipc: &FakeSwayIpc,
        t: &Target,
        o: &CaptureOptions,
    ) -> BackendResult<CapturedFrame> {
        super::capture(
            r,
            ipc,
            &[display("FIXTURE-1", 0., 1600., 1000., 1.)],
            t,
            o,
            None,
        )
    }
    use crate::peers::sway::{FakeRunner, FakeSwayIpc};

    const RED: [u8; 4] = [255, 0, 0, 255];
    const BLUE: [u8; 4] = [0, 0, 255, 255];

    fn grim(width: u32, height: u32, pixel: [u8; 4]) -> Result<Vec<u8>, io::Error> {
        FakeRunner::png(width, height, pixel)
    }

    fn options() -> CaptureOptions {
        CaptureOptions {
            cursor: false,
            crosshair: None,
            region: None,
        }
    }

    fn desktop(replies: Vec<Result<Vec<u8>, io::Error>>) -> (FakeRunner, FakeSwayIpc) {
        (FakeRunner::new(replies), FakeSwayIpc::default())
    }

    #[test]
    fn the_probe_takes_its_pixel_at_the_output_s_scale() {
        let (mut runner, _ipc) = desktop(vec![grim(1, 1, RED)]);
        probe(&mut runner, &display("DP-1", 0., 640., 360., 1.))
            .expect("a scale-1 output answers 1x1");
        assert_eq!(
            runner.args_of("grim"),
            vec![vec!["-t", "png", "-g", "0,0 1x1", "-"]
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>()]
        );
        let (mut runner, _ipc) = desktop(vec![grim(2, 2, RED)]);
        probe(&mut runner, &display("DP-1", 0., 640., 360., 2.))
            .expect("a scale-2 output answers the same request with 2x2");
    }

    #[test]
    fn the_probe_fails_when_grim_cannot_run_or_prints_no_png() {
        let (mut runner, _ipc) = desktop(vec![Err(io::ErrorKind::NotFound.into())]);
        assert!(probe(&mut runner, &display("DP-1", 0., 640., 360., 1.)).is_err());
        let (mut runner, _ipc) = desktop(vec![Ok(b"not a png".to_vec())]);
        probe(&mut runner, &display("DP-1", 0., 640., 360., 1.))
            .expect_err("an undecodable reply proves nothing");
    }

    #[test]
    fn a_desktop_capture_uses_one_grim_output_call_per_display_at_the_top_scale() {
        let ipc = FakeSwayIpc::default();
        let mut runner = FakeRunner::new(vec![grim(1280, 720, BLUE), grim(1280, 720, RED)]);
        let frame = super::capture(
            &mut runner,
            &ipc,
            &[
                display("HEADLESS-1", 0., 1280., 720., 1.),
                display("DP-2", 1280., 640., 360., 2.),
            ],
            &Target::Desktop,
            &options(),
            None,
        )
        .expect("frame");
        assert_eq!(
            frame.image.dimensions(),
            (3840, 1440),
            "the composite is drawn at the top scale"
        );
        assert_eq!(frame.image.get_pixel(100, 100).0, RED);
        assert_eq!(
            frame.image.get_pixel(3000, 200).0,
            BLUE,
            "the scale-2 output sits at x=2560 as 1280x720 pixels"
        );
        assert_eq!(
            runner.args_of("grim"),
            vec![
                vec!["-t", "png", "-o", "DP-2", "-"],
                vec!["-t", "png", "-o", "HEADLESS-1", "-"],
            ]
            .into_iter()
            .map(|args| args.into_iter().map(str::to_owned).collect::<Vec<_>>())
            .collect::<Vec<_>>()
        );
        assert_eq!(frame.route, CaptureRoute::Composite);
        assert!(!frame.occluders_visible);
        assert_eq!(frame.cursor, CursorMode::None);
    }

    #[test]
    fn an_output_whose_image_is_not_at_the_composite_scale_is_resized_into_place() {
        let ipc = FakeSwayIpc::default();
        let mut runner = FakeRunner::new(vec![grim(1280, 720, BLUE), grim(640, 360, RED)]);
        let frame = super::capture(
            &mut runner,
            &ipc,
            &[
                display("DP-1", 0., 640., 360., 1.),
                display("DP-2", 640., 640., 360., 2.),
            ],
            &Target::Desktop,
            &options(),
            None,
        )
        .expect("frame");
        assert_eq!(frame.image.dimensions(), (2560, 720));
        assert_eq!(frame.image.get_pixel(1279, 719).0, RED);
    }

    #[test]
    fn a_window_capture_crops_at_the_compositor_rect_with_occluders_visible() {
        let (mut runner, ipc) = desktop(vec![grim(400, 300, BLUE)]);
        let frame =
            capture(&mut runner, &ipc, &Target::Window("15".into()), &options()).expect("frame");
        assert_eq!(frame.image.dimensions(), (400, 300));
        assert_eq!(
            runner.args_of("grim"),
            vec![vec!["-t", "png", "-g", "100,100 400x300", "-"]
                .into_iter()
                .map(str::to_owned)
                .collect::<Vec<_>>()]
        );
        assert_eq!(frame.route, CaptureRoute::ScreencastCrop);
        assert!(frame.occluders_visible, "whatever covers the window shows");
    }

    #[test]
    fn an_unknown_window_or_display_is_refused_before_grim_runs() {
        let (mut runner, ipc) = desktop(Vec::new());
        assert_eq!(
            capture(&mut runner, &ipc, &Target::Window("99".into()), &options()).unwrap_err(),
            Refusal::bare(EngineCode::WindowNotFound)
        );
        assert_eq!(
            capture(
                &mut runner,
                &ipc,
                &Target::Display("nope".into()),
                &options()
            )
            .unwrap_err(),
            Refusal::bare(EngineCode::InvalidTarget)
        );
        assert!(runner.calls().is_empty());
    }

    #[test]
    fn the_cursor_flag_passes_c_to_grim() {
        let (mut runner, ipc) = desktop(vec![grim(1600, 1000, RED)]);
        let with_cursor = CaptureOptions {
            cursor: true,
            ..options()
        };
        let frame = capture(&mut runner, &ipc, &Target::Desktop, &with_cursor).expect("frame");
        assert_eq!(frame.cursor, CursorMode::Os);
        assert_eq!(runner.args_of("grim")[0][2], "-c");
    }

    #[test]
    fn the_crosshair_is_drawn_and_the_region_is_cropped() {
        let (mut runner, ipc) = desktop(vec![grim(1600, 1000, RED)]);
        let marked = CaptureOptions {
            crosshair: Some(Point { x: 10.5, y: 10.5 }),
            region: Some(Rect {
                x: 0.0,
                y: 0.0,
                width: 20.0,
                height: 12.0,
            }),
            ..options()
        };
        let frame = capture(&mut runner, &ipc, &Target::Desktop, &marked).expect("frame");
        assert_eq!(frame.image.dimensions(), (20, 12));
        let gray = [CROSSHAIR_GRAY, CROSSHAIR_GRAY, CROSSHAIR_GRAY, u8::MAX];
        assert_eq!(frame.image.get_pixel(11, 11).0, gray, "10.5 rounds to 11");
        assert_eq!(
            frame.image.get_pixel(11 + 8, 11).0,
            gray,
            "the arm reaches 8 pixels"
        );
        assert_eq!(frame.image.get_pixel(11 - 8, 11).0, gray, "either side");
        assert_eq!(frame.image.get_pixel(11 - 9, 11).0, RED, "and stops there");
        assert_eq!(frame.image.get_pixel(0, 0).0, RED);
    }

    #[test]
    fn a_region_outside_the_frame_is_capture_failed() {
        let (mut runner, ipc) = desktop(vec![grim(1600, 1000, RED)]);
        let outside = CaptureOptions {
            region: Some(Rect {
                x: 1580.0,
                y: 900.0,
                width: 500.0,
                height: 500.0,
            }),
            ..options()
        };
        assert_eq!(
            capture(&mut runner, &ipc, &Target::Desktop, &outside).unwrap_err(),
            Refusal::bare(EngineCode::CaptureFailed)
        );
    }

    #[test]
    fn a_bad_png_from_grim_is_capture_failed() {
        let (mut runner, ipc) = desktop(vec![Ok(b"not a png".to_vec())]);
        assert_eq!(
            capture(&mut runner, &ipc, &Target::Desktop, &options()).unwrap_err(),
            Refusal::bare(EngineCode::CaptureFailed)
        );
    }

    #[test]
    fn a_frame_encodes_as_png_bytes() {
        let (mut runner, ipc) = desktop(vec![grim(4, 2, RED)]);
        let frame = capture(&mut runner, &ipc, &Target::Desktop, &options()).expect("frame");
        let bytes = png(&frame.image).expect("png");
        assert!(bytes.starts_with(b"\x89PNG"));
    }

    #[test]
    fn probe_uses_the_actual_output_origin() {
        for (x, y) in [(200, 100), (-1600, -900)] {
            let mut runner = FakeRunner::new(vec![grim(1, 1, RED)]);
            let mut output = display("DP-1", f64::from(x), 640., 360., 1.);
            output.bounds.y = f64::from(y);
            probe(&mut runner, &output).unwrap();
            assert_eq!(runner.args_of("grim")[0][3], format!("{x},{y} 1x1"));
        }
    }
    #[test]
    fn hidden_window_never_runs_grim() {
        let mut runner = FakeRunner::new(vec![grim(4, 4, BLUE)]);
        let tree = crate::peers::sway::TREE_JSON.replace("\"visible\": true", "\"visible\": false");
        let ipc = FakeSwayIpc(Some(tree.into_bytes()));
        let result = capture(&mut runner, &ipc, &Target::Window("15".into()), &options());
        assert!(runner.calls().is_empty());
        assert_eq!(
            result.unwrap_err(),
            Refusal::new(EngineCode::CaptureUnavailable, Reason::Minimized)
        );
    }

    #[test]
    fn a_window_hidden_during_screencopy_discards_the_frame() {
        struct WorkspaceChange(std::cell::Cell<bool>);
        impl SwayIpc for WorkspaceChange {
            fn get_tree(&self) -> io::Result<Vec<u8>> {
                let visible = !self.0.replace(true);
                Ok(crate::peers::sway::TREE_JSON
                    .replace("\"visible\": true", &format!("\"visible\": {visible}"))
                    .into_bytes())
            }
        }
        let mut runner = FakeRunner::new(vec![grim(4, 4, BLUE)]);
        let result = super::capture(
            &mut runner,
            &WorkspaceChange(std::cell::Cell::new(false)),
            &[],
            &Target::Window("15".into()),
            &options(),
            None,
        );
        assert_eq!(
            result.unwrap_err(),
            Refusal::new(EngineCode::CaptureFailed, Reason::GeometryChanged)
        );
    }

    #[test]
    fn native_leaf_without_app_id_is_listed_and_captured() {
        let mut tree: serde_json::Value =
            serde_json::from_slice(&FakeSwayIpc::default().get_tree().unwrap()).unwrap();
        let nodes = &mut tree["nodes"][0]["nodes"][0]["nodes"];
        nodes[0]["app_id"] = serde_json::Value::Null;
        let mut unmapped = nodes[0].clone();
        unmapped["id"] = 13_001.into();
        unmapped["pid"] = serde_json::Value::Null;
        unmapped["app_id"] = "stale".into();
        let mut container = nodes[0].clone();
        container["id"] = 13_002.into();
        container["nodes"] = serde_json::json!([unmapped]);
        nodes.as_array_mut().unwrap().push(container);
        let ipc = FakeSwayIpc(Some(serde_json::to_vec(&tree).unwrap()));
        let rows = crate::sway::listing::list(&ipc).unwrap();
        assert_eq!(
            rows.iter().map(|w| w.id.as_str()).collect::<Vec<_>>(),
            ["12", "15"]
        );
        assert!(rows[0].focused && rows[0].app.is_empty() && rows[0].app_key.is_empty());
        let mut runner = FakeRunner::new(vec![grim(4, 4, RED)]);
        for id in ["11", "13001", "13002"] {
            assert_eq!(
                capture(&mut runner, &ipc, &Target::Window(id.into()), &options()).unwrap_err(),
                Refusal::bare(EngineCode::WindowNotFound)
            );
        }
        let shot = capture(&mut runner, &ipc, &Target::Window("12".into()), &options()).unwrap();
        assert_eq!(shot.image.get_pixel(0, 0).0, RED);
    }
}
