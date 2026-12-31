//! The engine's log: lines on stderr, for whoever runs it.

use std::fmt::Display;
use std::io::{self, ErrorKind, Write};
use std::sync::{Mutex, PoisonError};

/// Why the last line was not written, unless nobody is there to read one.
static UNWRITTEN: Mutex<Option<io::Error>> = Mutex::new(None);

/// Writes one line. `eprintln!` panics when that fails, and a host that died takes stderr with it: the
/// panic would end whatever logs, also a return of the desktop.
pub fn line(line: impl Display) {
    let mut unwritten = UNWRITTEN.lock().unwrap_or_else(PoisonError::into_inner);
    write(&mut io::stderr(), &mut unwritten, &line);
}

/// A failure other than a closed pipe is said with the next line that can be written.
fn write(out: &mut impl Write, unwritten: &mut Option<io::Error>, line: &dyn Display) {
    let missed = unwritten.take().map_or_else(String::new, |error| {
        format!("omo-computer-engine: warn log lines not written: {error}\n")
    });
    let written = out.write_all(format!("{missed}{line}\n").as_bytes());
    *unwritten = written
        .err()
        .filter(|error| error.kind() != ErrorKind::BrokenPipe);
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fails(ErrorKind);

    impl Write for Fails {
        fn write(&mut self, _: &[u8]) -> io::Result<usize> {
            Err(self.0.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_line_that_failed_is_told_with_the_next_one_unless_the_reader_is_gone() {
        for (kind, told) in [(ErrorKind::BrokenPipe, 0), (ErrorKind::StorageFull, 1)] {
            let mut unwritten = None;
            write(&mut Fails(kind), &mut unwritten, &"lost");
            let mut out = Vec::new();
            write(&mut out, &mut unwritten, &"second");
            write(&mut out, &mut unwritten, &"third");
            let said = String::from_utf8(out).expect("UTF-8");
            assert_eq!(said.matches("not written").count(), told, "{kind}: {said}");
            assert!(said.ends_with("second\nthird\n"), "{said}");
        }
    }
}
