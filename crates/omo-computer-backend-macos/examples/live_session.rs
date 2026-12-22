//! A real session over the live backend and its guard, for a check on a real Mac. The engine reads no
//! consent file yet and so admits no input; this driver hands the session a consent view.
//!
//! `live_session observe <window> <times>` reads the window's tree and prints what each read took.
//! `live_session cost <window> <times>` prints what the reads before one pointer event and before
//! one key take. The key is the release of a key that is not held, so nothing is sent.
//! `live_session type <window> <text>` types in the background; `\n` in the text is a Return.
//! It prints what the whole text took, focus proofs included.
//! `live_session lease <window> <text>` brings the window forward under a lease and types there,
//! keeps the lease until it ends, and prints how long after the user's input that was.
//! `live_session end <window> <escape|key|cancel|turn-end>` types a long text under a lease until that
//! ends it: press the key yourself for the first two. It prints how long the end took and the desktop
//! before and after. `turn-end` types nothing.

#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::time::{Duration, Instant};

    use omo_computer_backend_macos::backend::open;
    use omo_computer_core::backend::{Backend, InputEvent, Route, TaggedInput};
    use omo_computer_core::paths::Roots;
    use omo_computer_session::Session;
    use serde_json::{from_value, json};

    let args: Vec<String> = std::env::args().skip(1).collect();
    let [what, window, rest] = args.as_slice() else {
        return Err(
            "usage: live_session observe|cost|type|lease|end <window> <times|text|end>".into(),
        );
    };
    let (mut backend, guard) = open();
    if what == "cost" {
        let route = Route::BackgroundWindow {
            window: window.clone(),
        };
        let stray = TaggedInput {
            event: InputEvent::Key {
                key: "a".to_owned(),
                down: false,
            },
            tag: 0,
        };
        let times: u32 = rest.parse()?;
        let mut pointer = Vec::new();
        let mut key = Vec::new();
        for _ in 0..times.max(1) {
            let started = Instant::now();
            backend.window_route_facts(window, &[]);
            pointer.push(started.elapsed().as_micros());
            let started = Instant::now();
            let sent = backend.post_input(&stray, route.clone());
            key.push(started.elapsed().as_micros());
            let sent = sent.map_err(|refusal| format!("{refusal:?}"))?;
            assert_eq!(sent.count, 0, "nothing is sent");
        }
        for (input, mut us) in [("pointer", pointer), ("key", key)] {
            us.sort_unstable();
            let (median, p95) = (us[us.len() / 2], us[us.len() * 95 / 100]);
            let line = json!({ "input": input, "medianUs": median, "p95Us": p95 });
            println!("{line}");
        }
        return Ok(());
    }
    let view = guard.view();
    let home = tempfile::tempdir()?;
    let roots = Roots {
        state: home.path().join("state"),
        runtime: home.path().join("runtime"),
    };
    let backend = backend.with_host_consent(json!({ "stopHotkey": null }));
    let mut session = Session::for_roots(Box::new(backend), &roots);
    session.set_input_guard(Box::new(guard));
    let settings = json!({ "allowHostRelayOnlyStop": true, "reportMode": "object" });
    session
        .open(from_value(settings)?)
        .map_err(|refusal| format!("{refusal:?}"))?;
    session.stop_path_start(from_value(json!({}))?);
    session.stop_path_heartbeat();
    let text = rest.replace("\\n", "\n");
    match what.as_str() {
        "observe" => {
            for _ in 0..rest.parse::<u32>()? {
                let started = Instant::now();
                let read = session.observe(from_value(json!({ "target": window }))?);
                let ms = started.elapsed().as_millis();
                let refused = read.err().map(|error| format!("{:?}", error.refusal));
                println!("{}", json!({ "ms": ms, "refused": refused }));
            }
        }
        "type" => {
            let call = json!({ "target": window, "text": text });
            let started = Instant::now();
            let typed = session.type_text(from_value(call)?);
            let ms = started.elapsed().as_millis();
            println!(
                "{}",
                json!({ "ms": ms, "characters": text.chars().count() })
            );
            println!("{typed:?}");
        }
        "lease" => {
            session.control_grant(from_value(json!({ "reason": "live check" }))?);
            let frame = session
                .capture_frame(window, true, None)
                .map_err(|refusal| format!("{refusal:?}"))?;
            let to = json!({
                "target": window, "x": 20, "y": 60, "frameId": frame.frame_id,
                "delivery": "foreground"
            });
            println!("{:?}", session.move_pointer(from_value(to)?));
            let call = json!({ "target": "desktop", "text": text });
            println!("{:?}", session.type_text(from_value(call)?));
            let mut ended = view.ended_at();
            while let Some(wait) = session.expire_idle_lease() {
                ended = ended.or_else(|| view.ended_at());
                std::thread::sleep(wait.min(Duration::from_millis(5)));
                ended = ended.or_else(|| view.ended_at());
            }
            let ms = ended.map(|ended| ended.elapsed().as_millis());
            println!("{}", json!({ "overAfterMs": ms }));
        }
        "end" => {
            // Reads the desktop only: its own guard is never armed.
            let (mut reader, _) = open();
            let mut desktop = || {
                let surface = reader.foreground().ok_or("no foreground surface")?;
                surface.origin().map_err(|refusal| format!("{refusal:?}"))
            };
            session.control_grant(from_value(json!({ "reason": "live check" }))?);
            let frame = session
                .capture_frame(window, true, None)
                .map_err(|refusal| format!("{refusal:?}"))?;
            let before = desktop()?;
            let to = json!({
                "target": window, "x": 20, "y": 60, "frameId": frame.frame_id,
                "delivery": "foreground"
            });
            println!("{:?}", session.move_pointer(from_value(to)?));
            let ended = if rest == "turn-end" {
                let ended = Instant::now();
                session.control_revoke();
                ended
            } else {
                let watcher = std::thread::spawn(move || loop {
                    if let Some(ended) = view.ended_at() {
                        return ended;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                });
                if rest == "cancel" {
                    let cancel = session.cancel_handle();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_secs(1));
                        cancel.request();
                    });
                }
                let call = json!({ "target": "desktop", "text": "a".repeat(20_000) });
                println!("{:?}", session.type_text(from_value(call)?).err());
                session.call_over();
                if session.holds_lease() {
                    return Err("the text ended before anything ended the lease".into());
                }
                watcher.join().map_err(|_| "the watcher failed")?
            };
            let ms = ended.elapsed().as_millis();
            let after = desktop()?;
            let returned = session.desktop_returned();
            println!("before {before:?}\nafter  {after:?}\nreturned {returned:?}");
            println!(
                "{}",
                json!({ "end": rest, "ms": ms, "isBack": before == after })
            );
        }
        _ => return Err("observe, cost, type, lease or end".into()),
    }
    session.close().map_err(|refusal| format!("{refusal:?}"))?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("live_session: macOS only");
    std::process::exit(2);
}
