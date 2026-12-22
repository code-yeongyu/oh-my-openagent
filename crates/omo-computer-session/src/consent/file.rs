//! The consent file: the one the host wrote for this launch, sealed with the launch's key. It is judged
//! on the open descriptor, so it cannot be exchanged between the check and the read.
//!
//! The seal and the rising revision tell the host's last write from anything another program of the
//! same user put there. They do not stop such a program: it can read this process's environment.

use std::fs::File;
use std::io::Read;
use std::path::PathBuf;

use omo_computer_core::results::ConsentFault;
use serde::Deserialize;
use serde_json::Value;

use super::seal::SealKey;
use super::view::ConsentView;

/// Far above what a host writes.
const MAX_BYTES: u64 = 64 * 1024;

const MEMBERS: [&str; 9] = [
    "apps",
    "computerUse",
    "foreground",
    "foregroundInputLock",
    "fullAccess",
    "grants",
    "scope",
    "stopHotkey",
    "tampered",
];

/// Where the session reads the user's consent when the host hands it over outside the backend.
pub trait ConsentSource: Send {
    /// The view as the host last wrote it.
    ///
    /// # Errors
    /// Why there is none to trust. The session is then read-only.
    fn read(&mut self) -> Result<Value, ConsentFault>;
}

/// An engine that can be handed nothing.
impl ConsentSource for ConsentFault {
    fn read(&mut self) -> Result<Value, ConsentFault> {
        Err(*self)
    }
}

/// The file at the path the launch environment names.
pub struct ConsentFile {
    path: PathBuf,
    key: Option<SealKey>,
    /// The newest revision seen: an older file put back is not the host's last write.
    revision: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    seal: String,
    body: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Body {
    revision: u64,
    view: Value,
}

impl ConsentFile {
    /// Without a readable `key` no file can be told from a forged one, and every file is refused.
    #[must_use]
    pub fn new(path: PathBuf, key: Option<&str>) -> Self {
        Self {
            path,
            key: key.and_then(SealKey::parse),
            revision: 0,
        }
    }

    fn text(&self) -> Result<Vec<u8>, ConsentFault> {
        let file = os::open(&self.path)?;
        let mut text = Vec::new();
        file.take(MAX_BYTES + 1)
            .read_to_end(&mut text)
            .map_err(|_| ConsentFault::Unreadable)?;
        if text.len() as u64 > MAX_BYTES {
            return Err(ConsentFault::TooLarge);
        }
        Ok(text)
    }
}

impl ConsentSource for ConsentFile {
    fn read(&mut self) -> Result<Value, ConsentFault> {
        let malformed = |_| ConsentFault::Malformed;
        let Sealed { seal, body } = serde_json::from_slice(&self.text()?).map_err(malformed)?;
        if !self.key.is_some_and(|key| key.made(&seal, body.as_bytes())) {
            return Err(ConsentFault::Tampered);
        }
        let Body { revision, view } = serde_json::from_str(&body).map_err(malformed)?;
        if !is_exact(&view) {
            return Err(ConsentFault::Malformed);
        }
        if revision < self.revision {
            return Err(ConsentFault::Tampered);
        }
        self.revision = revision;
        Ok(view)
    }
}

/// Every member of a view and no other. [`ConsentView`] fills in what is missing, exec included, so
/// a file has to say it all.
fn is_exact(view: &Value) -> bool {
    let has = |value: &Value, members: &[&str]| {
        value.as_object().is_some_and(|object| {
            object.len() == members.len() && members.iter().all(|name| object.contains_key(*name))
        })
    };
    let is_entry = |entry: &Value| {
        entry.as_object().is_some_and(|entry| {
            entry
                .keys()
                .all(|name| ["appKey", "identity", "path"].contains(&name.as_str()))
        })
    };
    has(view, &MEMBERS)
        && has(&view["apps"], &["allow", "deny"])
        && view["apps"]["allow"]
            .as_array()
            .is_some_and(|entries| entries.iter().all(is_entry))
        && serde_json::from_value::<ConsentView>(view.clone()).is_ok()
}

#[cfg(unix)]
mod os {
    use std::io;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::Path;

    use super::{ConsentFault, File};

    pub(super) fn open(path: &Path) -> Result<File, ConsentFault> {
        let file = std::fs::OpenOptions::new()
            .read(true)
            // A FIFO in its place must not hold the engine up.
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|error| fault(&error))?;
        let meta = file.metadata().map_err(|error| fault(&error))?;
        // SAFETY: geteuid has no preconditions and cannot fail.
        let me = unsafe { libc::geteuid() };
        judge(meta.is_file(), meta.uid() == me, meta.mode()).map_or(Ok(file), Err)
    }

    fn fault(error: &io::Error) -> ConsentFault {
        match error.raw_os_error() {
            Some(libc::ENOENT) => ConsentFault::Missing,
            Some(libc::ELOOP) => ConsentFault::Linked,
            _ => ConsentFault::Unreadable,
        }
    }

    pub(super) const fn judge(is_file: bool, is_mine: bool, mode: u32) -> Option<ConsentFault> {
        if !is_file {
            Some(ConsentFault::NotAFile)
        } else if !is_mine {
            Some(ConsentFault::ForeignOwner)
        } else if mode & 0o077 != 0 {
            Some(ConsentFault::OpenToOthers)
        } else {
            None
        }
    }
}

/// No check of an open file's owner and access list exists here yet, so no file is trusted.
#[cfg(not(unix))]
mod os {
    use std::path::Path;

    use super::{ConsentFault, File};

    pub(super) const fn open(_path: &Path) -> Result<File, ConsentFault> {
        Err(ConsentFault::Unsupported)
    }
}

#[cfg(test)]
mod tests;
