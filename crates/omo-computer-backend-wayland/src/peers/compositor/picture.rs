//! What a client drew.

use std::os::unix::fs::FileExt;
use std::sync::Arc;

pub struct Picture {
    pub memory: Arc<std::fs::File>,
    pub size: (u32, u32),
}

impl Picture {
    /// The colour every pixel has.
    pub fn one_colour(&self) -> Option<u32> {
        let mut bytes = vec![0; (self.size.0 * self.size.1 * 4) as usize];
        self.memory.read_exact_at(&mut bytes, 0).ok()?;
        let mut pixels = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|pixel| u32::from_ne_bytes(*pixel));
        let first = pixels.next()?;
        pixels.all(|pixel| pixel == first).then_some(first)
    }
}
