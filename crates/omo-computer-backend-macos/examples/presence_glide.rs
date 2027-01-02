//! The engine side of the live cursor-glide leg (script/qa/computer/presence/macos-cursor-glide.ts):
//! the production renderer glides while the production capturer takes display stills, and the
//! trace and the stills' session-colour pixels are printed as one JSON line.
//!
//! scan: one still with no overlay, and where it holds each of the given colours.
//! keep: the overlay stays up during ten stills, then one still without exclusions is taken.
//! hide: the negative control, which takes the overlay down around every still.

#[cfg(target_os = "macos")]
mod live {
    use std::error::Error;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    use image::RgbaImage;
    use omo_computer_backend_macos::capture::helper::{HelperRequest, ShotTarget};
    use omo_computer_backend_macos::capture::os::Os;
    use omo_computer_backend_macos::capture::pixels::decode_png;
    use omo_computer_backend_macos::capture::seam::CaptureOs;
    use omo_computer_backend_macos::capture::Capturer;
    use omo_computer_backend_macos::guard::GuardView;
    use omo_computer_backend_macos::presence::Renderer;
    use omo_computer_core::backend::{CaptureOptions, Target};
    use omo_computer_core::results::{CursorTraceAction, CursorTraceFrame, DisplayInfo};
    use omo_computer_session::presence::look::Action;
    use omo_computer_session::presence::motion::{Display, Plan, Report};
    use omo_computer_session::presence::units::{PixelPoint, RefreshRate, Scale};
    use serde_json::{json, Value};

    type Outcome<T> = Result<T, Box<dyn Error + Send + Sync>>;

    const STILLS: usize = 10;
    const HIDDEN_STILLS: usize = 3;
    const REFRESH_HZ: f64 = 60.0;
    const STOPS: [(f64, f64); 4] = [(0.2, 0.25), (0.75, 0.7), (0.3, 0.65), (0.7, 0.2)];
    /// The share of a leg's time after which the next leg starts.
    const RETARGET: f64 = 0.4;
    /// Per channel, the same as probes/presence-observer.m.
    const TOLERANCE: u8 = 40;

    /// The pixels in `colour`, each `y * width + x`.
    fn ink(image: &RgbaImage, colour: [u8; 3]) -> Vec<usize> {
        let near = |(seen, ink): (&u8, &u8)| seen.abs_diff(*ink) <= TOLERANCE;
        let pixels = image.pixels().enumerate();
        let inked = pixels.filter(|(_, pixel)| pixel.0.iter().zip(&colour).all(near));
        inked.map(|(position, _)| position).collect()
    }

    /// A continuous glide over [STOPS], sampled from the shipped motion plan on this clock.
    struct Glide {
        display: Display,
        size: (f64, f64),
        id: u32,
        began: Instant,
        stop: usize,
        plan: Plan,
        trace: Vec<CursorTraceFrame>,
    }

    impl Glide {
        fn new(info: &DisplayInfo) -> Outcome<Self> {
            let display = Display {
                scale: Scale::new(info.scale).map_err(|e| e.to_string())?,
                refresh: RefreshRate::new(REFRESH_HZ).map_err(|e| e.to_string())?,
                reduced_motion: false,
            };
            let size = (
                info.bounds.width * info.scale,
                info.bounds.height * info.scale,
            );
            let from = at(size, 0);
            Ok(Self {
                display,
                size,
                id: info.id.parse()?,
                began: Instant::now(),
                stop: 1,
                plan: Plan::new(from, &report(size, 1, 0.0), &display),
                trace: Vec::new(),
            })
        }

        /// Draws the sample due now, then waits for the next refresh. The plan is retargeted
        /// before it comes to rest, so every refresh moves the mark.
        fn step(&mut self, renderer: &mut Renderer) -> Outcome<u64> {
            let now = self.began.elapsed().as_secs_f64() * 1_000.0;
            if now >= self.plan.start_ms + RETARGET * (self.plan.end_ms() - self.plan.start_ms) {
                self.stop += 1;
                let next = report(self.size, self.stop, now);
                self.plan = self.plan.retarget(&next, &self.display);
            }
            let point = self.plan.at(now).position;
            let frame = renderer
                .draw(self.id, point.x, point.y, CursorTraceAction::Navigate)
                .map_err(|fault| format!("draw: {fault:?}"))?;
            let drawn_ms = frame.t_ms;
            self.trace.push(frame);
            let frame_ms = self.display.refresh.frame_ms();
            let next = (now / frame_ms).floor().mul_add(frame_ms, frame_ms);
            let due = self.began + Duration::from_secs_f64(next / 1_000.0);
            thread::sleep(due.saturating_duration_since(Instant::now()));
            Ok(drawn_ms)
        }
    }

    fn at(size: (f64, f64), stop: usize) -> PixelPoint {
        let (x, y) = STOPS[stop % STOPS.len()];
        PixelPoint {
            x: size.0 * x,
            y: size.1 * y,
        }
    }

    fn report(size: (f64, f64), stop: usize, at_ms: f64) -> Report {
        Report {
            to: at(size, stop),
            action: Action::Navigate,
            at_ms,
        }
    }

    fn still(capturer: &mut Capturer<Os>, display: &str) -> Outcome<RgbaImage> {
        let options = CaptureOptions {
            cursor: false,
            crosshair: None,
            region: None,
        };
        let frame = capturer
            .capture(&Target::Display(display.to_owned()), &options)
            .map_err(|refusal| format!("still: {refusal:?}"))?;
        decode_png(&frame.bytes).map_err(|fault| format!("still: {fault:?}").into())
    }

    fn unexcluded(capturer: &mut Capturer<Os>, display: u32) -> Outcome<RgbaImage> {
        let request = HelperRequest::Screenshot {
            id: u64::MAX,
            target: ShotTarget::Display { display },
            cursor: false,
            exclude: Vec::new(),
        };
        capturer
            .os_mut()
            .helper()
            .and_then(|helper| helper.call(&request))
            .and_then(|frame| decode_png(&frame.png))
            .map_err(|fault| format!("unexcluded still: {fault:?}").into())
    }

    fn keep(mut capturer: Capturer<Os>, info: &DisplayInfo, hex: &str) -> Outcome<Value> {
        let colour = parse(hex)?;
        let mut renderer = open(hex)?;
        let mut glide = Glide::new(info)?;
        let drawn = Arc::new(AtomicU64::new(glide.step(&mut renderer)?));
        let clock = Arc::clone(&drawn);
        let (id, number) = (info.id.clone(), glide.id);
        let stills = thread::spawn(move || -> Outcome<(Vec<Value>, Vec<usize>)> {
            let mut stills = Vec::new();
            for _ in 0..STILLS {
                let from_ms = clock.load(Ordering::SeqCst);
                let seen = ink(&still(&mut capturer, &id)?, colour);
                let to_ms = clock.load(Ordering::SeqCst);
                stills.push(json!({"from_ms": from_ms, "to_ms": to_ms, "ink": seen}));
            }
            let control = ink(&unexcluded(&mut capturer, number)?, colour);
            Ok((stills, control))
        });
        while !stills.is_finished() {
            drawn.store(glide.step(&mut renderer)?, Ordering::SeqCst);
        }
        let (stills, unexcluded) = stills.join().map_err(|_| "the still thread panicked")??;
        Ok(
            json!({"scale": info.scale, "trace": glide.trace, "stills": stills,
            "unexcluded": unexcluded}),
        )
    }

    /// One still, and where it holds each palette colour.
    fn scan(mut capturer: Capturer<Os>, info: &DisplayInfo, palette: &[String]) -> Outcome<Value> {
        let image = still(&mut capturer, &info.id)?;
        let mut found = serde_json::Map::new();
        for hex in palette {
            found.insert(hex.clone(), json!(ink(&image, parse(hex)?)));
        }
        Ok(json!({"width": image.width(), "palette": found}))
    }

    fn hide(mut capturer: Capturer<Os>, info: &DisplayInfo, hex: &str) -> Outcome<Value> {
        let mut glide = Glide::new(info)?;
        for turn in 0..=HIDDEN_STILLS {
            let mut renderer = open(hex)?;
            for _ in 0..30 {
                glide.step(&mut renderer)?;
            }
            drop(renderer);
            if turn < HIDDEN_STILLS {
                still(&mut capturer, &info.id)?;
            }
        }
        Ok(json!({"scale": info.scale, "trace": glide.trace}))
    }

    fn open(hex: &str) -> Outcome<Renderer> {
        Renderer::open(hex, "ctrl+alt+shift+escape", GuardView::default())
            .map_err(|fault| format!("open: {fault:?}").into())
    }

    fn parse(hex: &str) -> Outcome<[u8; 3]> {
        let value = u32::from_str_radix(hex.trim_start_matches('#'), 16)?;
        let [_, red, green, blue] = value.to_be_bytes();
        Ok([red, green, blue])
    }

    pub fn run() -> Outcome<()> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let [mode, hex, ..] = args.as_slice() else {
            return Err("usage: presence_glide <scan|keep|hide> <#rrggbb>...".into());
        };
        let mut capturer = Capturer::open(GuardView::default());
        let displays = capturer
            .displays()
            .map_err(|refusal| format!("displays: {refusal:?}"))?;
        let main = displays
            .iter()
            .find(|d| d.primary)
            .ok_or("no main display")?;
        let result = match mode.as_str() {
            "scan" => scan(capturer, main, &args[1..])?,
            "keep" => keep(capturer, main, hex)?,
            "hide" => hide(capturer, main, hex)?,
            other => return Err(format!("unknown mode {other}").into()),
        };
        println!("{result}");
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    live::run()
}

#[cfg(not(target_os = "macos"))]
fn main() -> std::process::ExitCode {
    eprintln!("presence_glide runs on macOS only");
    std::process::ExitCode::from(2)
}
