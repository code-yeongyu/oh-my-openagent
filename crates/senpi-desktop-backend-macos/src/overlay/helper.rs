//! Private helper; EOF or the engine's death closes the panel and ends the process.
use super::{
    coordination,
    motion::{Frame, Motion},
    panel::CursorPanel,
    wire::{self, Command},
};
use objc2::{rc::autoreleasepool, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy, NSScreen};
use objc2_foundation::{NSDate, NSRunLoop};
use std::fs::File;
use std::io;
use std::path::Path;
use std::sync::mpsc::{sync_channel, RecvTimeoutError};
use std::time::{Duration, Instant};

const POLL_INTERVAL: Duration = Duration::from_millis(16);

fn flush_runloop(runloop: &NSRunLoop) {
    autoreleasepool(|_| {
        runloop.runUntilDate(&NSDate::dateWithTimeIntervalSinceNow(0.0));
    });
}

pub(crate) fn run() -> io::Result<()> {
    if let Err(error) = crate::parent_death::exit_with_parent() {
        eprintln!("cursor-overlay: no parent-death watch, stdin EOF still ends it: {error}");
    }
    let mtm =
        MainThreadMarker::new().ok_or_else(|| io::Error::other("overlay requires main thread"))?;
    let app = NSApplication::sharedApplication(mtm);
    if !app.setActivationPolicy(NSApplicationActivationPolicy::Accessory)
        || NSScreen::screens(mtm).count() == 0
    {
        return Err(io::Error::other(
            "cursor overlay needs an interactive GUI session",
        ));
    }
    let panel = CursorPanel::new(mtm);
    let lock_path = coordination::path()?;
    let mut visible = None;
    let mut registered = false;
    let mut last_frame = None;
    let (send, receive) = sync_channel(1);
    let reader = std::thread::Builder::new()
        .name("cursor-overlay-ipc".to_owned())
        .spawn(move || {
            let mut input = io::stdin().lock();
            while let Ok(command) = wire::read::<Command>(&mut input) {
                if send.send(command).is_err() {
                    break;
                }
            }
        })?;
    let mut output = io::stdout().lock();
    let mut motion = Motion::default();
    let started = Instant::now();
    let mut hidden: Option<(u64, Instant)> = None;
    let runloop = NSRunLoop::mainRunLoop();
    flush_runloop(&runloop);
    wire::write(&mut output, &panel.reply(0)?)?;
    loop {
        let now_ms = started.elapsed().as_secs_f64() * 1000.0;
        if let Some((token, since)) = hidden {
            // A pipe ACK is not a compositor fence: check WindowServer absence
            // and let its compositor settle before acknowledging capture.
            let absent = crate::focus::window_info()
                .map_err(|error| io::Error::other(error.to_string()))?
                .iter()
                .all(|window| window.pid != std::process::id() || !window.on_screen);
            if absent && since.elapsed() >= Duration::from_millis(50) {
                wire::write(&mut output, &panel.reply(token)?)?;
                hidden = None;
            }
        }
        let frame = motion.frame(now_ms);
        let mutated = autoreleasepool(|_| {
            render(
                &panel,
                frame,
                mtm,
                &mut visible,
                &mut registered,
                &mut last_frame,
                &lock_path,
            )
        })?;
        if mutated || hidden.is_some() {
            flush_runloop(&runloop);
        }
        let active = frame.is_some_and(|frame| frame.alpha > 0.0);
        let wait = if hidden.is_some() || (!registered && active) {
            Some(POLL_INTERVAL)
        } else {
            motion.next_delay(now_ms)
        };
        let command = match wait {
            None => match receive.recv() {
                Ok(command) => Some(command),
                Err(_) => {
                    if last_frame.is_some() || panel.isVisible() {
                        panel.orderOut(None);
                        flush_runloop(&runloop);
                    }
                    reader
                        .join()
                        .map_err(|_| io::Error::other("overlay reader panicked"))?;
                    return Ok(());
                }
            },
            Some(delay) => match receive.recv_timeout(delay) {
                Ok(command) => Some(command),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => {
                    if last_frame.is_some() || panel.isVisible() {
                        panel.orderOut(None);
                        flush_runloop(&runloop);
                    }
                    reader
                        .join()
                        .map_err(|_| io::Error::other("overlay reader panicked"))?;
                    return Ok(());
                }
            },
        };
        if let Some(command) = command {
            let now_ms = started.elapsed().as_secs_f64() * 1000.0;
            let token = command.token();
            match command {
                Command::Probe { .. } => wire::write(&mut output, &panel.reply(token)?)?,
                Command::Target { x, y, .. } => {
                    if !x.is_finite() || !y.is_finite() {
                        return Err(io::Error::other("non-finite cursor target"));
                    }
                    motion.target(x, y, now_ms);
                    let changed = autoreleasepool(|_| {
                        render(
                            &panel,
                            motion.frame(now_ms),
                            mtm,
                            &mut visible,
                            &mut registered,
                            &mut last_frame,
                            &lock_path,
                        )
                    })?;
                    if changed {
                        flush_runloop(&runloop);
                    }
                    wire::write(&mut output, &panel.reply(token)?)?;
                }
                Command::Hide { .. } => {
                    motion.suspend(token);
                    if last_frame.is_some() || panel.isVisible() {
                        panel.orderOut(None);
                        flush_runloop(&runloop);
                    }
                    last_frame = None;
                    visible = None;
                    hidden = Some((token, Instant::now()));
                }
                Command::Resume { .. } => {
                    motion.resume(token);
                    let changed = autoreleasepool(|_| {
                        render(
                            &panel,
                            motion.frame(now_ms),
                            mtm,
                            &mut visible,
                            &mut registered,
                            &mut last_frame,
                            &lock_path,
                        )
                    })?;
                    if changed {
                        flush_runloop(&runloop);
                    }
                    wire::write(&mut output, &panel.reply(token)?)?;
                }
            }
        }
    }
}

fn render(
    panel: &CursorPanel,
    frame: Option<Frame>,
    mtm: MainThreadMarker,
    visible: &mut Option<File>,
    registered: &mut bool,
    last_frame: &mut Option<Frame>,
    lock_path: &Path,
) -> io::Result<bool> {
    let Some(active) = frame.filter(|frame| frame.alpha > 0.0) else {
        *visible = None;
        if last_frame.take().is_some() || panel.isVisible() {
            panel.render(None, mtm)?;
            return Ok(true);
        }
        return Ok(false);
    };
    if !*registered && visible.is_none() {
        *visible = coordination::visible(coordination::open(lock_path)?)?;
        if visible.is_none() {
            if last_frame.take().is_some() || panel.isVisible() {
                panel.render(None, mtm)?;
                return Ok(true);
            }
            return Ok(false);
        }
    }
    let mut mutated = false;
    if *last_frame != Some(active) || !*registered {
        panel.render(Some(active), mtm)?;
        *last_frame = Some(active);
        mutated = true;
    }
    if !*registered {
        let window_id = panel.reply(0)?.window_id;
        *registered = crate::focus::window_info()
            .map_err(|e| io::Error::other(e.to_string()))?
            .iter()
            .any(|window| {
                window.window_number == window_id
                    && window.pid == std::process::id()
                    && window.cursor_overlay
            });
        if *registered {
            // First publication is complete. Future frames reuse this excluded window ID.
            *visible = None;
        }
    }
    Ok(mutated)
}
