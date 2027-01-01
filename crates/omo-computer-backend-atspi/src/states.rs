//! An AT-SPI state set as the bus sends it.

use crate::bus::States;

fn is_set(words: &[u32], bit: usize) -> bool {
    words
        .get(bit / 32)
        .is_some_and(|word| word & (1 << (bit % 32)) != 0)
}

/// The states of an AT-SPI state set, by their fixed bit numbers.
pub fn states(words: &[u32]) -> States {
    let set = |bit| is_set(words, bit);
    States {
        active: set(1),
        iconified: set(15),
        checked: set(4),
        // GTK 4 says only `sensitive`.
        enabled: set(8) || set(24),
        expandable: set(9),
        expanded: set(10),
        focused: set(12),
        selected: set(23),
        checkable: set(41),
    }
}

pub fn editable(words: &[u32]) -> bool {
    is_set(words, 7)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_bits_read_from_both_words() {
        let read = states(&[1 << 12 | 1 << 24, 1 << 9]);
        assert!(read.focused && read.enabled && read.checkable);
        assert!(!read.checked && !read.selected);
        assert_eq!(states(&[]), States::default());
    }
}
