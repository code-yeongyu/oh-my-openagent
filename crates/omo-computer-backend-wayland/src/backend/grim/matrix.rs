//! Exercise real composition with a distinct, opaque PNG for every output.
use super::*;
use crate::peers::sway::{FakeRunner, FakeSwayIpc};
use omo_computer_core::frame::FrameGeometry;
use omo_computer_core::listing::Rect;

const COLORS: [[u8; 4]; 3] = [[229, 9, 10, 255], [0, 177, 14, 255], [2, 9, 181, 255]];
const W: u32 = 31;
const H: u32 = 19;

struct Tiles {
    count: usize,
    native: (u32, u32),
    calls: Vec<usize>,
}
impl CommandRunner for Tiles {
    fn run(&mut self, program: &str, args: &[String]) -> io::Result<Vec<u8>> {
        assert_eq!(program, "grim");
        let index = args.iter().position(|v| v == "-o").unwrap();
        let i = args[index + 1].parse::<usize>().unwrap();
        self.calls.push(i);
        let (w, h) = if i + 1 == self.count {
            self.native
        } else {
            (29, 17)
        };
        FakeRunner::png(w, h, COLORS[i])
    }
}

fn outputs(n: usize, step: (i32, i32), scale: f64) -> Vec<DisplayInfo> {
    (0..n)
        .map(|i| DisplayInfo {
            id: i.to_string(),
            primary: i == 0,
            truncated: None,
            scale: if i + 1 == n { scale } else { 1. },
            bounds: Rect {
                x: f64::from(-71 + i as i32 * step.0),
                y: f64::from(-29 + i as i32 * step.1),
                width: if i + 1 == n { W.into() } else { 29. },
                height: if i + 1 == n { H.into() } else { 17. },
            },
        })
        .collect()
}

#[test]
fn a_named_capture_only_reads_the_selected_tile() {
    let screens = outputs(3, (31, 0), 1.75);
    let mut runner = Tiles {
        count: 3,
        native: (54, 33),
        calls: vec![],
    };
    let options = CaptureOptions {
        crosshair: None,
        region: None,
        cursor: false,
    };
    let frame = capture(
        &mut runner,
        &FakeSwayIpc::default(),
        &screens,
        &Target::Display("1".into()),
        &options,
        None,
    )
    .unwrap();
    assert_eq!(runner.calls, [1]);
    assert_eq!(frame.image.dimensions(), (29, 17));
    assert!(frame.image.pixels().all(|p| p.0 == COLORS[1]));
}

#[test]
fn fractional_tiles_share_edges_and_only_gaps_are_transparent() {
    for scale in [1.0_f64, 1.1, 1.25, 1.3333, 1.5, 1.75, 2., 2.5, 3.] {
        for count in 1..=3 {
            for step in [(29, 0), (0, 17), (29, -7), (-5, 17), (34, 0), (0, 22)] {
                check(count, step, scale);
            }
        }
    }
}

fn check(count: usize, step: (i32, i32), scale: f64) {
    let screens = outputs(count, step, scale);
    let native = (
        (scale * f64::from(W)).round() as u32,
        (scale * f64::from(H)).round() as u32,
    );
    let mut runner = Tiles {
        count,
        native,
        calls: vec![],
    };
    let mut plan = composite(&screens, &DisplaySelector::All, None).unwrap();
    let opts = CaptureOptions {
        cursor: false,
        crosshair: None,
        region: None,
    };
    let frame = capture(
        &mut runner,
        &FakeSwayIpc::default(),
        &screens,
        &Target::Desktop,
        &opts,
        Some(&mut plan),
    )
    .unwrap();
    assert_eq!(runner.calls.len(), count);
    let geometry = FrameGeometry::desktop(plan.regions, plan.width, plan.height, 1);
    // Integer half-up oracle. Check the whole canvas, not just the reported rectangles:
    // a bad rectangle must not silently turn an unpainted strip into a declared gap.
    let edge = |p: i32, d: u32, pixels: u32| (p as u32 * pixels + d / 2) / d;
    let x = |p| edge(p, W, native.0);
    let y = |p| edge(p, H, native.1);
    let last = count as i32 - 1;
    let extent = |delta: i32, length: i32| {
        if delta >= 0 || count == 1 {
            last * delta + length
        } else {
            length.max(-last * delta + length - 2)
        }
    };
    let size = (x(extent(step.0, 31)), y(extent(step.1, 19)));
    assert_eq!(frame.image.dimensions(), size);
    assert_eq!((geometry.width, geometry.height), size);
    let mut expected = RgbaImage::new(size.0, size.1);
    for (i, region) in geometry.regions.iter().enumerate() {
        let dx = i as i32 * step.0 - last * step.0.min(0);
        let dy = i as i32 * step.1 - last * step.1.min(0);
        let (w, h) = if i + 1 == count { (31, 19) } else { (29, 17) };
        let (l, t, r, b) = (x(dx), y(dy), x(dx + w), y(dy + h));
        assert_eq!(
            region.pixel,
            Rect {
                x: l.into(),
                y: t.into(),
                width: (r - l).into(),
                height: (b - t).into()
            }
        );
        for yy in t..b {
            for xx in l..r {
                expected.put_pixel(xx, yy, Rgba(COLORS[i]));
            }
        }
        for (px, py) in [(l, t), (r - 1, b - 1)] {
            let (px, py) = (f64::from(px), f64::from(py));
            let (lx, ly) = geometry.map_point(px, py, None).unwrap();
            let (back_x, back_y) = geometry.unmap_point(lx, ly, None).unwrap();
            assert!((back_x - px).abs() < 1e-8 && (back_y - py).abs() < 1e-8);
        }
    }
    assert!(
        frame.image == expected,
        "scale {scale} count {count} step {step:?}"
    );
}

#[test]
fn a_window_crop_maps_each_axis_to_the_shot_after_the_crosshair() {
    use omo_computer_core::frame::CROSSHAIR_GRAY;
    use omo_computer_core::params::Point;
    let source = RgbaImage::from_fn(500, 374, |x, y| Rgba([x as u8, y as u8, 55, 255]));
    let mut runner = FakeRunner::new(vec![Ok(png(&source).unwrap())]);
    let opts = CaptureOptions {
        cursor: true,
        // In the uncropped frame, as on X11: (13, 269) lands at (12, 18) of the crop.
        crosshair: Some(Point { x: 13., y: 269. }),
        // Window 15 occupies [100,500) x [100,400). Map both endpoints into
        // the 500 x 374 shot: [1,29) x [251,374), not a 1.25x crop on both axes.
        region: Some(Rect {
            x: 101.,
            y: 301.,
            width: 22.,
            height: 99.,
        }),
    };
    let frame = capture(
        &mut runner,
        &FakeSwayIpc::default(),
        &[],
        &Target::Window("15".into()),
        &opts,
        None,
    )
    .unwrap();
    assert_eq!(frame.image.dimensions(), (28, 123));
    assert_eq!(frame.image.get_pixel(0, 0), source.get_pixel(1, 251));
    assert_eq!(frame.image.get_pixel(27, 122), source.get_pixel(28, 373));
    assert_eq!(
        frame.image.get_pixel(12, 18).0,
        [CROSSHAIR_GRAY, CROSSHAIR_GRAY, CROSSHAIR_GRAY, 255]
    );
    assert_eq!(frame.cursor, CursorMode::Os);
    assert!(runner.args_of("grim")[0].iter().any(|arg| arg == "-c"));
}
