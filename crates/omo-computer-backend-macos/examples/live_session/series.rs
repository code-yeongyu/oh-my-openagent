//! Row 14. The kit watches delivery and posts Escape independently. A refusal or a
//! completed series without an Escape is not evidence that the guard interrupted work.

use std::time::{Duration, Instant};

use omo_computer_session::Session;
use serde_json::{from_value, json};

use super::live;

pub fn run(
    session: &mut Session,
    window: &str,
    kind: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let point = json!({"target":window,"x":100,"y":140,"delivery":"foreground"});
    let limit = Instant::now() + Duration::from_secs(30);
    println!("WORK\t{}", std::process::id());
    let mut calls = 0;
    while Instant::now() < limit && session.holds_lease() {
        calls += 1;
        let result = match kind {
            "keys" => session
                .press_key(from_value(json!({
                    "target":"desktop", "chord":"a", "repeat":200
                }))?)
                .map(drop),
            "text" => session
                .type_text(from_value(json!({
                    "target":"desktop", "text":"a".repeat(20_000)
                }))?)
                .map(drop),
            "click" => session.click(from_value(point.clone())?).map(drop),
            "scroll" => {
                let mut wheel = point.clone();
                wheel["dy"] = json!(40);
                session.scroll(from_value(wheel)?).map(drop)
            }
            _ => {
                // Each name denotes a fresh QA bundle: asking for an open one sends nothing.
                let prefix = kind.strip_prefix("open-MacQA-").ok_or("unknown series")?;
                if calls > 6 || !prefix.chars().all(|c| c.is_ascii_alphanumeric()) {
                    break;
                }
                let name = format!("MacQA-{prefix}-{calls}");
                session.get_app(from_value(json!({"name":name}))?).map(drop)
            }
        };
        session.call_over();
        if let Err(error) = result {
            println!("refused {:?}", error.refusal);
            break;
        }
    }
    let held = session.holds_lease();
    let escaped = live::escaped(session);
    println!(
        "{}",
        json!({"calls": calls, "escaped":escaped, "held":held})
    );
    Ok(())
}
