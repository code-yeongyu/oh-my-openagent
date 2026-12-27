//! The real session over the real X11 backend, for the live scenarios. The engine binary reads no
//! consent file yet and therefore refuses every input on a real desktop; this driver hands the
//! session the consent view a host would, and serves the calls the scenarios make as JSON-RPC
//! lines. It also reaches the two parts no engine method calls yet: the agent's cursor and the
//! accessibility `press`.
use std::io::{BufRead, Write};

use omo_computer_backend_atspi::{AtspiTree, LiveBus};
use omo_computer_backend_x11::{accessibility_tree, Windows, X11Backend, X11Connection};
use omo_computer_core::ax::{walk, AxReader, Limits};
use omo_computer_core::backend::{Backend, CaptureOptions, Refusal, Semantic, Target};
use omo_computer_core::params::Point;
use omo_computer_core::paths;
use omo_computer_core::results::ExecReply;
use omo_computer_session::{Refused, Session};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

type Reply = Result<Value, Value>;

struct Live {
    session: Session,
    /// A second backend: the session keeps its own to itself.
    screen: X11Backend,
    tree: AtspiTree<LiveBus, Windows<X11Connection>>,
}

fn refusal(refusal: &Refusal) -> Value {
    json!({ "code": refusal.code.wire(), "reason": refusal.reason.map(|reason| reason.wire()) })
}

fn refused(refused: &Refused) -> Value {
    let mut error = refusal(&refused.refusal);
    if let Some(delivered) = refused.stamps.delivered {
        error["delivered"] = json!({ "count": delivered.count, "of": delivered.of });
    }
    error["disposition"] = json!(refused.interrupted);
    error
}

fn read<T: DeserializeOwned>(params: Value) -> Result<T, Value> {
    serde_json::from_value(params)
        .map_err(|error| json!({ "code": "InvalidParams", "reason": error.to_string() }))
}

fn exec(reply: Result<ExecReply, Refused>) -> Reply {
    reply
        .map(|report| json!(report))
        .map_err(|error| refused(&error))
}

fn number(params: &Value, name: &str) -> f64 {
    params[name].as_f64().unwrap_or(f64::NAN)
}

impl Live {
    fn answer(&mut self, method: &str, params: Value) -> Reply {
        let plain = |error: Refusal| refusal(&error);
        match method {
            "session.open" => self
                .session
                .open(read(params)?)
                .map(|opened| json!(opened))
                .map_err(plain),
            "stopPath.start" => self
                .session
                .stop_path_start_checked(read(params)?)
                .map(|status| json!(status))
                .map_err(plain),
            "windows" => self
                .session
                .windows(read(params)?)
                .map(|list| json!(list))
                .map_err(plain),
            "displays" => self
                .session
                .displays()
                .map(|list| json!(list))
                .map_err(plain),
            "capture" => self
                .session
                .capture(read(params)?)
                .map(|frame| json!(frame))
                .map_err(plain),
            "click" => exec(self.session.click(read(params)?)),
            "typeText" => exec(self.session.type_text(read(params)?)),
            "move" => exec(self.session.move_pointer(read(params)?)),
            "cursor.draw" => {
                let at = Point {
                    x: number(&params, "x"),
                    y: number(&params, "y"),
                };
                self.screen
                    .draw_cursor(at, 0x15_5d_fc)
                    .map(|()| Value::Null)
                    .map_err(plain)
            }
            "cursor.clear" => self
                .screen
                .clear_cursor()
                .map(|()| Value::Null)
                .map_err(plain),
            "cursor.capture" => {
                let options = CaptureOptions {
                    cursor: false,
                    crosshair: None,
                    region: None,
                };
                let frame = self
                    .screen
                    .capture(&Target::Desktop, &options)
                    .map_err(plain)?;
                let path = params["path"].as_str().unwrap_or_default();
                std::fs::write(path, frame.bytes)
                    .map_err(|error| json!({ "code": error.to_string() }))?;
                Ok(Value::Null)
            }
            "ax.press" => self.press(&params),
            _ => Err(json!({ "code": "MethodNotFound" })),
        }
    }

    /// Presses the control titled `title` in `target`.
    fn press(&mut self, params: &Value) -> Reply {
        let plain = |error: Refusal| refusal(&error);
        let root = self
            .tree
            .root(params["target"].as_str().unwrap_or_default())
            .map_err(plain)?;
        let limits = Limits::of(&self.tree);
        let title = params["title"].as_str();
        let found = walk(&mut self.tree, root.node, &limits);
        let control = found
            .nodes
            .iter()
            .find(|node| node.read.title.as_deref() == title);
        let handle = control
            .and_then(|node| node.read.handle)
            .ok_or(json!({ "code": "NoSuchControl" }))?;
        self.tree
            .perform(handle, &Semantic("press".into()))
            .map(|sent| json!(sent.count))
            .map_err(plain)
    }
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let display = std::env::var("DISPLAY")?;
    let bus = std::env::var("DBUS_SESSION_BUS_ADDRESS")?;
    let scale = std::env::var("GDK_SCALE").ok();
    let backend = X11Backend::from_env(Some(&display), scale.as_deref(), Some(&bus))
        .with_host_consent(json!({ "stopHotkey": null }));
    let roots = paths::resolve(|name| std::env::var(name).ok())
        .map_err(|unavailable| unavailable.to_string())?;
    let mut live = Live {
        session: Session::for_roots(Box::new(backend), &roots),
        screen: X11Backend::from_env(Some(&display), scale.as_deref(), None),
        tree: accessibility_tree(&display, scale.as_deref(), &bus)?,
    };
    let mut output = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let method = request["method"].as_str().unwrap_or_default().to_owned();
        let reply = match live.answer(&method, request["params"].clone()) {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": request["id"], "result": result }),
            Err(data) => {
                let error = json!({ "code": 0, "message": "refused", "data": data });
                json!({ "jsonrpc": "2.0", "id": request["id"], "error": error })
            }
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
    Ok(())
}
