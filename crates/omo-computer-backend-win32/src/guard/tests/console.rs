//! Whether a live test may post real input: only in the session at the machine's own console, and
//! only when the system says so. Anything unreadable is a refusal.

/// What the system says about the login session of this process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LoginSession {
    pub own: u32,
    /// `None` when no session is at the console.
    pub at_console: Option<u32>,
    pub is_active: bool,
    pub is_unlocked: bool,
}

pub fn may_post(session: Option<LoginSession>) -> Result<(), &'static str> {
    let session = session.ok_or("the login session is unreadable")?;
    if session.at_console != Some(session.own) {
        return Err("the login session is not at the console");
    }
    if !session.is_active {
        return Err("the login session is not active");
    }
    if !session.is_unlocked {
        return Err("the login session is locked");
    }
    Ok(())
}

#[test]
fn input_is_posted_only_from_the_unlocked_session_at_the_console() {
    let at_console = LoginSession {
        own: 2,
        at_console: Some(2),
        is_active: true,
        is_unlocked: true,
    };
    assert_eq!(may_post(Some(at_console)), Ok(()));
    let refused = [
        None,
        Some(LoginSession {
            at_console: None,
            ..at_console
        }),
        Some(LoginSession {
            at_console: Some(1),
            ..at_console
        }),
        Some(LoginSession {
            is_active: false,
            ..at_console
        }),
        Some(LoginSession {
            is_unlocked: false,
            ..at_console
        }),
    ];
    for session in refused {
        assert!(may_post(session).is_err(), "{session:?}");
    }
}
