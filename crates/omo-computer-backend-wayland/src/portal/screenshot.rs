//! One picture of the whole desktop, taken by the portal and handed over as a file.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::io::Write as _;
use std::path::PathBuf;

use rustix::fs::{Mode, OFlags};
use zbus::zvariant::Value;

use super::{text, Failure, Portal, Wait, DIALOG, SCREENSHOT};

/// Far above any desktop's picture.
const LARGEST: u64 = 256 * 1024 * 1024;

impl Portal {
    /// Takes a picture and removes the portal's file.
    ///
    /// # Errors
    /// The user or the portal refused, or the stop chord was pressed meanwhile.
    pub fn screenshot(&self) -> Result<Vec<u8>, Failure> {
        let wait = Wait {
            limit: DIALOG,
            pointless: |shared| shared.stop,
        };
        let body = |token: &str| {
            let options = HashMap::from([
                ("handle_token", Value::from(token.to_owned())),
                ("interactive", Value::from(false)),
            ]);
            ("", options)
        };
        let results = self.request((SCREENSHOT, "Screenshot"), body, wait)?;
        let uri = results.get("uri").and_then(text);
        let path = uri
            .as_deref()
            .and_then(file_path)
            .ok_or_else(|| Failure::Failed(format!("no picture file in {uri:?}")))?;
        let picture = read(&path);
        if let Err(error) = std::fs::remove_file(&path) {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: the picture file stays: {error}"
            );
        }
        picture.map_err(|error| Failure::Failed(format!("the picture cannot be read: {error}")))
    }
}

/// The path of a `file:` URI on this host.
fn file_path(uri: &str) -> Option<PathBuf> {
    let encoded = uri.strip_prefix("file://")?;
    let encoded = encoded.strip_prefix("localhost").unwrap_or(encoded);
    let mut bytes = encoded.bytes();
    let mut path = Vec::with_capacity(encoded.len());
    while let Some(byte) = bytes.next() {
        path.push(if byte == b'%' {
            let digits = [bytes.next()?, bytes.next()?];
            u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?
        } else {
            byte
        });
    }
    let path = PathBuf::from(String::from_utf8(path).ok()?);
    path.is_absolute().then_some(path)
}

fn read(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file = File::from(rustix::fs::open(path, flags, Mode::empty())?);
    if !file.metadata()?.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let mut bytes = Vec::new();
    file.take(LARGEST).read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_local_absolute_file_is_read() {
        let path = |uri| file_path(uri).map(|path| path.display().to_string());
        assert_eq!(path("file:///a/b%20c.png").as_deref(), Some("/a/b c.png"));
        assert_eq!(path("file://localhost/a.png").as_deref(), Some("/a.png"));
        for bad in ["https://a/b.png", "file://b.png", "file:///a%2", "/a.png"] {
            assert_eq!(path(bad), None, "{bad}");
        }
    }
}
