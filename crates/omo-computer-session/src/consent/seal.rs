//! The seal of a consent file: HMAC-SHA-256 (RFC 2104) under the key the host gave this engine.

use sha2::{Digest, Sha256};

const BLOCK: usize = 64;

/// The key of one launch.
#[derive(Clone, Copy)]
pub(super) struct SealKey([u8; 32]);

impl SealKey {
    /// Reads 64 hex digits.
    pub(super) fn parse(text: &str) -> Option<Self> {
        bytes(text).map(Self)
    }

    /// Whether `seal` was made over `body` with this key.
    pub(super) fn made(&self, seal: &str, body: &[u8]) -> bool {
        let made = self.seal(body);
        // Compared whole, so that the time it takes says nothing about where they differ.
        bytes(seal).is_some_and(|seal| {
            made.iter()
                .zip(seal)
                .fold(0, |differs, (made, given)| differs | (made ^ given))
                == 0
        })
    }

    fn seal(&self, body: &[u8]) -> [u8; 32] {
        let pad = |with: u8| {
            let mut block = [with; BLOCK];
            for (byte, key) in block.iter_mut().zip(self.0) {
                *byte ^= key;
            }
            block
        };
        let inner = Sha256::new()
            .chain_update(pad(0x36))
            .chain_update(body)
            .finalize();
        Sha256::new()
            .chain_update(pad(0x5c))
            .chain_update(inner)
            .finalize()
            .into()
    }
}

fn bytes(hex: &str) -> Option<[u8; 32]> {
    let digits = hex.as_bytes();
    if digits.len() != 64 || !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let mut read = [0; 32];
    for (byte, pair) in read.iter_mut().zip(digits.as_chunks::<2>().0) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(read)
}
