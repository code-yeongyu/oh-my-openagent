//! Where the engine finds its helper programs. The host names each one in a variable, because an
//! update may have replaced what lies under the plain name since this engine started. Without the
//! variable it is the file beside the engine.

use std::path::PathBuf;

pub(crate) fn helper_path(name: &str, variable: &str) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os(variable) {
        return Some(PathBuf::from(path));
    }
    Some(std::env::current_exe().ok()?.with_file_name(name))
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn the_variable_wins_over_the_file_beside_the_engine() {
        // Cargo sets this one for every test process.
        let named = helper_path("helper", "CARGO_MANIFEST_DIR");
        assert_eq!(
            named.as_deref(),
            Some(Path::new(env!("CARGO_MANIFEST_DIR")))
        );

        let engine = std::env::current_exe().expect("the test binary");
        let beside = helper_path("helper", "OMO_COMPUTER_NO_SUCH_VARIABLE");
        assert_eq!(beside, Some(engine.with_file_name("helper")));
    }
}
