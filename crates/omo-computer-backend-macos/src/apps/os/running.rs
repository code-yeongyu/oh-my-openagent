//! The processes of an application, as the kernel names them.

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use crate::apps::seam::Bundle;
use crate::ax::os::process_query;
use crate::capture::os::process;

/// macOS runs a downloaded application from a read-only copy below this directory.
const TRANSLOCATED: &str = "/AppTranslocation/";

/// The processes whose executable is the bundle's main one.
pub fn running(bundle: &Bundle) -> Vec<u32> {
    let main = Path::new(&bundle.executable);
    let file = |path: &Path| path.metadata().ok().map(|m| (m.dev(), m.ino()));
    let Some(main_file) = file(main) else {
        return Vec::new();
    };
    process_query::all_pids()
        .into_iter()
        .filter(|pid| {
            let Some(path) = process::path(*pid) else {
                return false;
            };
            // One file can have several paths: Safari's lies behind a link in /Applications.
            path.file_name() == main.file_name()
                && (file(&path) == Some(main_file)
                    || (path.to_string_lossy().contains(TRANSLOCATED)
                        && process::bundle_id(*pid).as_ref() == Some(&bundle.id)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::running;
    use crate::apps::seam::Bundle;

    #[test]
    fn a_process_is_found_by_its_executable() {
        let of = |executable: &std::path::Path| Bundle {
            id: String::new(),
            path: String::new(),
            executable: executable.to_string_lossy().into_owned(),
        };
        let own = std::env::current_exe().expect("this test's executable");
        assert_eq!(running(&of(&own)), [std::process::id()]);
        assert_eq!(running(&of("/no/such/file".as_ref())), [0u32; 0]);
    }
}
