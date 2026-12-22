//! Keys for one exact window through the background key route, for a live check on a real desktop.
//!
//! `bg_key <pid> <window> <tag> text <text>` types; `bg_key <pid> <window> <tag> chord <a+b+c>`
//! presses the keys in order and releases them in reverse. Prints one JSON line.

#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use omo_computer_backend_macos::guard::GuardView;
    use omo_computer_backend_macos::keys::os::Desk;
    use omo_computer_backend_macos::keys::seam::KeyTarget;
    use omo_computer_backend_macos::keys::KeyRoute;
    use omo_computer_core::backend::Refusal;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let [pid, window, tag, what, keys] = args.as_slice() else {
        return Err("usage: bg_key <pid> <window> <tag> text|chord <keys>".into());
    };
    let target = KeyTarget {
        pid: pid.parse()?,
        window: window.parse()?,
    };
    let tag: u64 = tag.parse()?;
    let mut route = KeyRoute::new(
        Desk::open(GuardView::default()).ok_or("the background key route is unavailable")?,
    );
    let mut refused: Option<Refusal> = None;
    let (sent, of) = match what.as_str() {
        "text" => {
            let typed = route.text(target, keys, tag, &mut || false);
            refused = typed.refusal;
            (typed.sent, typed.of)
        }
        "chord" => {
            let names: Vec<&str> = keys.split('+').collect();
            let presses = names.iter().map(|name| (*name, true));
            let releases = names.iter().rev().map(|name| (*name, false));
            let (mut sent, mut of) = (0, 0);
            for (name, down) in presses.chain(releases) {
                of += 1;
                match route.key(target, name, down, tag) {
                    Ok(delivered) => sent += delivered.count,
                    Err(refusal) => {
                        refused = Some(refusal);
                        break;
                    }
                }
            }
            (sent, of)
        }
        _ => return Err("text or chord".into()),
    };
    let restoration = route.finish();
    let refused = refused.map(|refusal| {
        let reason = refusal.reason.map(|reason| reason.wire());
        serde_json::json!({ "code": refusal.code.wire(), "reason": reason })
    });
    println!(
        "{}",
        serde_json::json!({
            "sent": sent, "of": of, "refused": refused, "focus": format!("{restoration:?}")
        })
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("bg_key: macOS only");
    std::process::exit(2);
}
