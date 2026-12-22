//! Opens an application or its window in the background, for the live check
//! `script/qa/computer/probes/hosted-macos-app-open.ts`, without an engine around it.
//!
//! `open_app console` checks this login session and does nothing else; `open_app open <target>`
//! opens; `open_app close-windows <target>` closes the application's windows, for the setup;
//! `open_app pid <target>` names its process. Each prints one JSON line.
//!
//! It starts and drives real applications, so it runs only in a session that says it is disposable
//! and that has the console.

#[cfg(target_os = "macos")]
mod console;

#[cfg(target_os = "macos")]
fn main() -> Result<(), String> {
    use omo_computer_backend_macos::ax::os::Server;
    use omo_computer_backend_macos::guard::GuardView;

    let is = |name: &str, value: &str| std::env::var(name).as_deref() == Ok(value);
    if !is("RUNNER_ENVIRONMENT", "github-hosted") && !is("OMO_COMPUTER_QA_SESSION", "1") {
        return Err("needs a hosted runner or a disposable QA session; nothing was done".into());
    }
    console::held()?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut server = Server::open(GuardView::default());
    let answer = match args.as_slice() {
        ["console"] => serde_json::json!({ "console": true }),
        ["open", target] => live::open(&mut server, target)?,
        ["close-windows", target] => live::close_windows(&mut server, target)?,
        ["pid", target] => live::pid(&mut server, target)?,
        _ => return Err("usage: open_app console | open|close-windows|pid <target>".into()),
    };
    println!("{answer}");
    Ok(())
}

#[cfg(target_os = "macos")]
mod live {
    use omo_computer_backend_macos::apps::os::MacDesk;
    use omo_computer_backend_macos::apps::seam::{AppWindows, Bundle, Desk};
    use omo_computer_backend_macos::apps::{open as open_app, Failure, Opened, Request};
    use omo_computer_backend_macos::ax::os::Server;
    use omo_computer_backend_macos::ax::seam::{AxServer, AxStatus, Listed};
    use omo_computer_core::ax::{Slice, SLICE_MS};
    use omo_computer_session::consent::{AppTarget, BoundIdentity, Consent};
    use serde_json::{json, Value};

    const CLOSE_DEADLINE_MS: u64 = 5_000;

    fn desk(server: &mut Server) -> Result<MacDesk<'_>, String> {
        MacDesk::over(server).ok_or_else(|| "a private symbol did not resolve".into())
    }

    pub fn open(server: &mut Server, target: &str) -> Result<Value, String> {
        let consent = Consent::default();
        let mut desk = desk(server)?;
        let start = desk.now_ms();
        let result = open_app(
            &mut desk,
            Request {
                target,
                admit: &mut |bundle| {
                    let app = AppTarget {
                        app_key: bundle.id.clone(),
                        bound: BoundIdentity::new(Some(bundle.executable.clone()), None),
                    };
                    let admitted = consent.admit_exec(Some(&app));
                    admitted
                        .map(drop)
                        .map_err(|denial| denial.refusal.refusal())
                },
                interrupted: &mut || false,
            },
        );
        let ms = desk.now_ms() - start;
        Ok(match result {
            Ok(Opened::Appeared { pid, window }) => {
                json!({ "result": "appeared", "pid": pid, "window": window, "ms": ms })
            }
            Ok(Opened::AlreadyOpen { pid, windows }) => {
                json!({ "result": "already_open", "pid": pid, "windows": windows, "ms": ms })
            }
            Err(failure) => {
                let refusal = failure.refusal();
                let result = match failure {
                    Failure::Refused(_) => "refused",
                    Failure::CameForward { .. } => "came_forward",
                    Failure::NoWindow => "no_window",
                    Failure::Interrupted => "interrupted",
                };
                json!({
                    "result": result,
                    "code": refusal.code.wire(),
                    "reason": refusal.reason.map(|reason| reason.wire()),
                    "detail": format!("{failure:?}"),
                    "ms": ms,
                })
            }
        })
    }

    fn process(desk: &mut MacDesk<'_>, target: &str) -> Result<u32, String> {
        let bundles: Vec<Bundle> = if target.starts_with('/') {
            desk.bundle_at(target).into_iter().collect()
        } else {
            desk.installed(target)
        };
        let pids: Vec<u32> = bundles.iter().flat_map(|b| desk.processes(b)).collect();
        match pids.as_slice() {
            [pid] => Ok(*pid),
            _ => Err(format!("one running {target}, not {pids:?}")),
        }
    }

    pub fn pid(server: &mut Server, target: &str) -> Result<Value, String> {
        Ok(json!({ "pid": process(&mut desk(server)?, target)? }))
    }

    pub fn close_windows(server: &mut Server, target: &str) -> Result<Value, String> {
        let pid = process(&mut desk(server)?, target)?;
        let mut closed = 0;
        for number in numbers(&mut desk(server)?, pid)? {
            if close(server, pid, number) != AxStatus::Done {
                return Err(format!("window {number} did not take the close"));
            }
            closed += 1;
        }
        let mut desk = desk(server)?;
        let until_ms = desk.now_ms() + CLOSE_DEADLINE_MS;
        while !numbers(&mut desk, pid)?.is_empty() {
            if desk.now_ms() >= until_ms {
                return Err(format!("{target} still has a window"));
            }
            desk.pause(until_ms);
        }
        Ok(json!({ "pid": pid, "closed": closed }))
    }

    fn numbers(desk: &mut MacDesk<'_>, pid: u32) -> Result<Vec<u32>, String> {
        match desk.app_windows(pid) {
            AppWindows::Listed(windows) if windows.iter().all(|w| w.role == "AXWindow") => {
                Ok(windows.iter().filter_map(|w| w.number).collect())
            }
            other => Err(format!("accessibility names no windows: {other:?}")),
        }
    }

    /// Its close button, or Cancel for a panel that has none.
    fn close(server: &mut Server, pid: u32, number: u32) -> AxStatus {
        let Listed::Found(window) = server.window(pid, number, SLICE_MS) else {
            return AxStatus::Gone;
        };
        let Slice::Read(parts) = server.children(window, 0, 64, SLICE_MS) else {
            return AxStatus::Failed;
        };
        let button = parts.into_iter().find(|part| {
            matches!(server.read(*part, SLICE_MS), Slice::Read(Some(read))
                if read.subrole.as_deref() == Some("AXCloseButton"))
        });
        match button {
            Some(button) => server.perform(button, "AXPress"),
            None => server.perform(window, "AXCancel"),
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("open_app: macOS only");
    std::process::exit(2);
}
