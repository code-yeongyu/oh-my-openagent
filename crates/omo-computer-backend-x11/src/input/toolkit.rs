//! Which clients act on an event another client sent. X returns no receipt for one, so the
//! background route is open only to toolkits that dispatch sent core events like real ones: Xt
//! (Athena, Motif) and Tk. The toolkit is read from what the process maps and runs, never from
//! `WM_CLASS`, which any client can choose.

use std::path::Path;

use omo_computer_core::error::Reason;

/// What one process shows of itself under `/proc`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Evidence {
    /// File names of the shared objects the process maps.
    pub libraries: Vec<String>,
    /// The file name of its executable.
    pub executable: String,
    /// A child runs with `--type=`, as the helpers of Chromium and Electron do.
    pub chromium_helpers: bool,
}

/// Whether a sent click reaches the client's widgets.
///
/// # Errors
/// The reason the background route is closed to this client.
pub fn admits(evidence: &Evidence) -> Result<(), Reason> {
    let maps = |prefix: &str| {
        evidence
            .libraries
            .iter()
            .any(|name| name.starts_with(prefix))
    };
    if evidence.chromium_helpers {
        return Err(Reason::ChromiumElectron);
    }
    // xterm is an Xt client that drops sent events unless a resource it keeps to itself is on.
    let terminal = evidence.executable.ends_with("xterm");
    // A process may load Xt beside the toolkit that draws its windows.
    let other = ["libgtk-", "libQt", "libxul"]
        .iter()
        .any(|prefix| maps(prefix));
    if (maps("libXt.so") || maps("libtk") || maps("libtcl9tk")) && !terminal && !other {
        return Ok(());
    }
    Err(Reason::Toolkit)
}

/// Reads the evidence of `pid` under `proc_root`; `None` when its maps cannot be read.
#[must_use]
pub fn read(proc_root: &Path, pid: u32) -> Option<Evidence> {
    let dir = proc_root.join(pid.to_string());
    let maps = std::fs::read_to_string(dir.join("maps")).ok()?;
    let mut libraries: Vec<String> = maps
        .lines()
        .filter_map(|line| line.split_whitespace().nth(5)?.rsplit('/').next())
        .filter(|name| name.contains(".so"))
        .map(str::to_owned)
        .collect();
    libraries.sort_unstable();
    libraries.dedup();
    let executable = std::fs::read_link(dir.join("exe"))
        .ok()
        .and_then(|exe| Some(exe.file_name()?.to_string_lossy().into_owned()))
        .unwrap_or_default();
    let children =
        std::fs::read_to_string(dir.join(format!("task/{pid}/children"))).unwrap_or_default();
    let chromium_helpers = children.split_whitespace().any(|child| {
        std::fs::read(proc_root.join(child).join("cmdline")).is_ok_and(|argv| {
            argv.split(|byte| *byte == 0)
                .any(|arg| arg.starts_with(b"--type="))
        })
    });
    Some(Evidence {
        libraries,
        executable,
        chromium_helpers,
    })
}
