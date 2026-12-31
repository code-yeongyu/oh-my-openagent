//! The launch environment, read once. What only this process may know leaves the environment before
//! anything else runs, so no process the engine starts inherits it.

use crate::route::{CONSENT_FILE_SEAM, CONSENT_KEY_SEAM};

/// The variables this engine was launched with.
pub struct Launch(Vec<(String, String)>);

impl Launch {
    /// Call before any thread or child is started: the environment belongs to the whole process.
    pub fn take() -> Self {
        let text = |part: std::ffi::OsString| part.to_string_lossy().into_owned();
        let vars = std::env::vars_os()
            .map(|(name, value)| (text(name), text(value)))
            .collect();
        for name in [CONSENT_FILE_SEAM, CONSENT_KEY_SEAM] {
            std::env::remove_var(name);
        }
        Self(vars)
    }

    pub fn vars(&self) -> &[(String, String)] {
        &self.0
    }

    pub fn get(&self, name: &str) -> Option<String> {
        let found = self.0.iter().find(|(key, _)| key == name);
        found.map(|(_, value)| value.clone())
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    const ROLE: &str = "OMO_ENGINE_TEST_ROLE";

    /// Plays the engine in a process of its own: takes the launch environment and starts a child,
    /// which prints what it inherited.
    #[test]
    fn plays_an_engine_that_starts_a_child() {
        if std::env::var_os(ROLE).is_none() {
            return;
        }
        let launch = Launch::take();
        assert_eq!(launch.get(CONSENT_FILE_SEAM).as_deref(), Some("/the/file"));
        assert_eq!(launch.get(CONSENT_KEY_SEAM).as_deref(), Some("the key"));
        let (shell, args) = if cfg!(windows) {
            ("cmd", ["/C", "set"])
        } else {
            ("/bin/sh", ["-c", "env"])
        };
        let child = Command::new(shell).args(args).status();
        assert!(child.expect("a child").success());
    }

    #[test]
    fn a_child_of_the_engine_inherits_its_environment_without_the_consent() {
        let engine = Command::new(std::env::current_exe().expect("this test binary"))
            .args(["--exact", "--nocapture"])
            .arg("launch::tests::plays_an_engine_that_starts_a_child")
            .env(ROLE, "engine")
            .env(CONSENT_FILE_SEAM, "/the/file")
            .env(CONSENT_KEY_SEAM, "the key")
            .output()
            .expect("the engine's role");
        assert!(engine.status.success(), "{engine:?}");
        let inherited = String::from_utf8_lossy(&engine.stdout);
        assert!(inherited.contains(ROLE), "the child's own: {inherited}");
        assert!(!inherited.contains("OMO_COMPUTER_CONSENT"), "{inherited}");
        assert!(!inherited.contains("the key"), "{inherited}");
    }
}
