//! Denial memory and the per-app stop (acceptance 71, 72; ASB-13/31 shape). Both live until a
//! newer user message and are per hand (one `Consent` per hand). They restrict, so they cover an app
//! by who signed the code at its path, through an update and while a part of that cannot be read.
//! What the user allows is bound to the exact code instead (`super::identity`).

use super::AppTarget;

/// The consent part a prompt asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    Tier,
    Foreground,
    AppScope,
}

/// Who signed the code; both empty for code that nobody's team signed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Signer {
    team: Option<String>,
    name: Option<String>,
}

/// An app as a stop or a denial knows it; `None` where it could not be read.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Known {
    app_key: String,
    path: Option<String>,
    signer: Option<Signer>,
}

impl From<&AppTarget> for Known {
    fn from(app: &AppTarget) -> Self {
        Self {
            app_key: app.app_key.to_ascii_lowercase(),
            path: app.bound.path.clone(),
            signer: app.bound.identity.as_ref().map(|code| Signer {
                team: code.team_id.clone(),
                name: code.signer.clone(),
            }),
        }
    }
}

impl Known {
    /// Whether `app` may be this one: nothing that was read of both differs.
    fn covers(&self, app: &Self) -> bool {
        fn agree<T: PartialEq>(known: Option<&T>, seen: Option<&T>) -> bool {
            known.zip(seen).is_none_or(|(known, seen)| known == seen)
        }
        self.app_key == app.app_key
            && agree(self.path.as_ref(), app.path.as_ref())
            && agree(self.signer.as_ref(), app.signer.as_ref())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Memory {
    denied: Vec<(Part, Option<Known>)>,
    stopped: Vec<Known>,
    /// Escape under a lease that named no app stops every foreground call.
    foreground: bool,
}

impl Memory {
    /// The host's prompt for `part` (on `app`, for a part that names one) was denied.
    pub fn deny(&mut self, part: Part, app: Option<&AppTarget>) {
        let denied = (part, app.map(Known::from));
        if !self.denied.contains(&denied) {
            self.denied.push(denied);
        }
    }

    #[must_use]
    pub fn is_denied(&self, part: Part, app: Option<&AppTarget>) -> bool {
        let app = app.map(Known::from);
        self.denied
            .iter()
            .any(|(denied, known)| match (known, &app) {
                (Some(known), Some(app)) => *denied == part && known.covers(app),
                (None, None) => *denied == part,
                (Some(_), None) | (None, Some(_)) => false,
            })
    }

    /// "Stop computer use in <app>" on the presence surface: that app leaves the scope.
    pub fn stop_app(&mut self, app: &AppTarget) {
        let app = Known::from(app);
        if !self.stopped.contains(&app) {
            self.stopped.push(app);
        }
    }

    #[must_use]
    pub fn is_stopped(&self, app: &AppTarget) -> bool {
        let app = Known::from(app);
        self.stopped.iter().any(|known| known.covers(&app))
    }

    #[must_use]
    pub const fn has_stopped_app(&self) -> bool {
        !self.stopped.is_empty()
    }

    pub fn stop_foreground(&mut self) {
        self.foreground = true;
    }

    #[must_use]
    pub const fn is_foreground_stopped(&self) -> bool {
        self.foreground
    }

    /// A newer user message clears all of it.
    pub fn user_message(&mut self) {
        self.denied.clear();
        self.stopped.clear();
        self.foreground = false;
    }
}
