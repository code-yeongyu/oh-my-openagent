//! The code signature of a running process, as the kernel enforces it on the pages it runs. The file on
//! the disk may have been replaced since the process started, so it is not asked.

#[cfg(target_os = "macos")]
pub mod os;

use omo_computer_core::listing::CodeIdentity;

pub const CDHASH_BYTES: usize = 20;

/// `CS_VALID`: the code still is what was signed.
const VALID: u32 = 0x0000_0001;
/// `CS_SIGNED`: the process has a signature, valid or not.
const SIGNED: u32 = 0x2000_0000;

/// What the kernel answered; `None` where it did not.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Answers {
    pub flags: Option<u32>,
    pub cdhash: Option<[u8; CDHASH_BYTES]>,
    /// `Some(None)`: signed by nobody's team, as macOS itself and ad-hoc signed code are.
    pub team: Option<Option<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Signature {
    /// The kernel did not answer in full.
    #[default]
    Unreadable,
    Unsigned,
    /// Signed, and changed since.
    Broken,
    Signed {
        cdhash: [u8; CDHASH_BYTES],
        team: Option<String>,
    },
}

impl From<Answers> for Signature {
    fn from(answers: Answers) -> Self {
        let Some(flags) = answers.flags else {
            return Self::Unreadable;
        };
        if flags & SIGNED == 0 {
            return Self::Unsigned;
        }
        if flags & VALID == 0 {
            return Self::Broken;
        }
        match (answers.cdhash, answers.team) {
            (Some(cdhash), Some(team)) => Self::Signed { cdhash, team },
            (None, _) | (_, None) => Self::Unreadable,
        }
    }
}

impl Signature {
    /// What consent can be bound to. Only a signature that was read in full and still holds is one.
    #[must_use]
    pub fn identity(self) -> Option<CodeIdentity> {
        match self {
            Self::Signed { cdhash, team } => Some(CodeIdentity {
                team_id: team,
                cdhash: Some(cdhash.iter().map(|byte| format!("{byte:02x}")).collect()),
                signer: None,
                hash: None,
            }),
            Self::Unreadable | Self::Unsigned | Self::Broken => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Answers, Signature, CDHASH_BYTES, SIGNED, VALID};

    const HASH: [u8; CDHASH_BYTES] = [0xab; CDHASH_BYTES];

    fn read(flags: u32) -> Answers {
        Answers {
            flags: Some(flags),
            cdhash: Some(HASH),
            team: Some(Some("TEAM123456".to_owned())),
        }
    }

    #[test]
    fn only_a_signature_that_was_read_in_full_and_holds_is_an_identity() {
        let whole = read(SIGNED | VALID);
        let rows = [
            (Answers::default(), Signature::Unreadable),
            (read(VALID), Signature::Unsigned),
            (read(SIGNED), Signature::Broken),
            (
                Answers {
                    cdhash: None,
                    ..whole.clone()
                },
                Signature::Unreadable,
            ),
            (
                Answers {
                    team: None,
                    ..whole.clone()
                },
                Signature::Unreadable,
            ),
        ];
        for (answers, signature) in rows {
            let judged = Signature::from(answers.clone());
            assert_eq!(judged, signature, "{answers:?}");
            assert_eq!(judged.identity(), None, "{answers:?}");
        }
        let identity = Signature::from(whole).identity().expect("signed");
        assert_eq!(identity.team_id.as_deref(), Some("TEAM123456"));
        assert_eq!(identity.cdhash, Some("ab".repeat(CDHASH_BYTES)));
    }

    #[test]
    fn code_without_a_team_is_known_by_its_hash() {
        let answers = Answers {
            team: Some(None),
            ..read(SIGNED | VALID)
        };
        let identity = Signature::from(answers).identity().expect("signed");
        assert_eq!((identity.team_id, identity.cdhash.is_some()), (None, true));
    }
}
