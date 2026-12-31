//! One left click through the background pointer route, for the hosted live leg
//! (`script/qa/computer/probes/hosted-macos-bg-click.ts`).
//!
//! `bg_click <window> <x> <y> <current|other|unknown> <tag>` prints one JSON line.

#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use omo_computer_backend_macos::guard::GuardView;
    use omo_computer_backend_macos::pointer::{Address, BackgroundPointer};
    use omo_computer_core::backend::{InputEvent, TaggedInput};
    use omo_computer_core::params::{Button, Point};

    let args: Vec<String> = std::env::args().skip(1).collect();
    let [window, x, y, placement, tag] = args.as_slice() else {
        return Err("usage: bg_click <window> <x> <y> <placement> <tag>".into());
    };
    let address = Address {
        window,
        placement: serde_json::from_value(placement.as_str().into())?,
        modifiers: 0,
    };
    let point = Point {
        x: x.parse()?,
        y: y.parse()?,
    };
    let tag: u64 = tag.parse()?;
    let button = |down| InputEvent::Button {
        button: Button::Left,
        down,
    };
    let mut pointer = BackgroundPointer::open(GuardView::default())
        .ok_or("the background pointer is unavailable")?;
    let mut accepted = 0;
    for event in [InputEvent::PointerMove(point), button(true), button(false)] {
        if let Err(refusal) = pointer.post(&address, &TaggedInput { event, tag }) {
            let reason = refusal.reason.map(|reason| reason.wire());
            let refused = serde_json::json!({ "code": refusal.code.wire(), "reason": reason });
            println!(
                "{}",
                serde_json::json!({ "accepted": accepted, "refused": refused })
            );
            return Ok(());
        }
        accepted += 1;
    }
    println!("{}", serde_json::json!({ "accepted": accepted }));
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("bg_click: macOS only");
    std::process::exit(2);
}
