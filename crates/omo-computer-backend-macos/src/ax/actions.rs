//! AX actions on refs and the value-verb ladder: `press` falls back AXPress -> AXConfirm ->
//! AXPick; `setValue` writes `AXValue`, which the session reads back; `selectText` writes the
//! selected range. An act the app did not answer may have happened and is never sent again. Every act first re-checks the ref's window identity, so a ref from before a relaunch
//! answers `StaleRef{identity_changed}` with nothing sent.

use omo_computer_core::ax::{AxHandle, Slice, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, Semantic};
use omo_computer_core::error::{EngineCode, Reason};

use super::handles::Retained;
use super::popups;
use super::reader::MacAx;
use super::seam::{AxServer, AxStatus, AxValue, Element};

pub(super) const ONE: Delivered = Delivered { count: 1, of: 1 };

/// The controls whose value is a text the user could type. Only these are held to a web page's rule
/// when it cannot be read whether they lie in one; see [`MacAx::set_value`].
const TEXT_ROLES: &[&str] = &["AXTextField", "AXTextArea", "AXComboBox"];

/// The rungs of a press.
pub(super) const PRESS: &[&str] = &["AXPress", "AXConfirm", "AXPick"];

fn ladder(semantic: &str) -> Option<&'static [&'static str]> {
    Some(match semantic {
        "press" => PRESS,
        "confirm" => &["AXConfirm"],
        "cancel" => &["AXCancel"],
        "showMenu" => &["AXShowMenu"],
        "increment" => &["AXIncrement"],
        "decrement" => &["AXDecrement"],
        "pick" => &["AXPick"],
        // The names an element's own `actions` give, each for that action alone.
        "AXPress" => &["AXPress"],
        "AXConfirm" => &["AXConfirm"],
        "AXCancel" => &["AXCancel"],
        "AXShowMenu" => &["AXShowMenu"],
        "AXIncrement" => &["AXIncrement"],
        "AXDecrement" => &["AXDecrement"],
        "AXPick" => &["AXPick"],
        _ => return None,
    })
}

pub(super) fn unsupported() -> Refusal {
    Refusal::new(EngineCode::AxUnsupported, Reason::PerformUnsupported)
}

fn status(status: AxStatus) -> BackendResult<Delivered> {
    match status {
        AxStatus::Done => Ok(ONE),
        AxStatus::Unsupported => Err(unsupported()),
        AxStatus::Gone => Err(Refusal::bare(EngineCode::StaleRef)),
        AxStatus::Unanswered => Err(Refusal::bare(EngineCode::AxUnconfirmed)),
        AxStatus::Failed => Err(Refusal::bare(EngineCode::AxFailed)),
    }
}

impl<S: AxServer> MacAx<S> {
    /// The live element behind `handle`, after the identity check.
    fn acting(&mut self, handle: AxHandle) -> BackendResult<Retained> {
        let retained = self
            .handles
            .get(handle)
            .cloned()
            .ok_or(Refusal::bare(EngineCode::StaleRef))?;
        let now = self
            .server
            .window_owner(retained.window)
            .map(|o| (o.pid, o.process_start));
        if now != Some((retained.pid, retained.process_start)) {
            return Err(Refusal::new(EngineCode::StaleRef, Reason::IdentityChanged));
        }
        Ok(retained)
    }

    /// A semantic action on a ref.
    ///
    /// # Errors
    /// `StaleRef` for a dead or re-identified ref, `AxUnsupported{perform_unsupported}` when no
    /// rung of the ladder is supported, `AxFailed` when the app refused, `AxUnconfirmed` when it did
    /// not answer.
    pub fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        let element = self.acting(handle)?.element;
        if action.0 == "focus" {
            return status(self.server.set(element, "AXFocused", AxValue::Bool(true)));
        }
        let rungs = ladder(&action.0).ok_or_else(unsupported)?;
        status(self.climb(element, rungs))
    }

    /// Performs the first of `rungs` the element supports.
    pub(super) fn climb(&mut self, element: Element, rungs: &[&str]) -> AxStatus {
        for rung in rungs {
            match self.server.perform(element, rung) {
                AxStatus::Unsupported => {}
                other => return other,
            }
        }
        AxStatus::Unsupported
    }

    /// Whether `element` reads back as `value`.
    pub(super) fn shows(&mut self, element: Element, value: &str) -> bool {
        matches!(
            self.server.read(element, SLICE_MS),
            Slice::Read(Some(read)) if read.value.as_deref() == Some(value)
        )
    }

    /// `setValue`: chooses a popup button's option by title; on any other control writes
    /// `AXValue`. What the control shows afterwards is the session's to read.
    ///
    /// A web page puts a value into the field that has the focus, whichever field it was sent to,
    /// and answers that all went well. So a control of a page, whatever its role, is written only
    /// while it has the focus, and afterwards must show exactly `text` and still have it: the focus
    /// can move between the read and the write. A control that masks, trims or otherwise reformats
    /// what it takes cannot be told from one the write missed, so it is `AxUnconfirmed` too. The
    /// write is never repeated and never undone, and this never sets the focus: that brings the
    /// browser to the front, which a click in the background does not.
    ///
    /// A page control that never takes the focus (a slider, a custom widget) is therefore always
    /// refused with nothing written; a click or one of its own actions still reaches it. When the way
    /// up to the window cannot be read in time, a text field counts as one of a page, and any other
    /// control as native: most are, and refusing them would break controls that take a value without
    /// the focus.
    ///
    /// # Errors
    /// As [`Self::perform`]; for a popup button `AxUnconfirmed` when it does not report the option,
    /// `AmbiguousTarget` or `InvalidTarget` when the text does not name one enabled option. For a
    /// control of a web page `AxUnsupported`, with nothing written, while it has no focus, and
    /// `AxUnconfirmed` when the write is not confirmed there; for a text field without the focus
    /// `AxFailed`, with nothing written, when it cannot be read whether it lies in a page.
    pub fn set_value(&mut self, handle: AxHandle, text: &str) -> BackendResult<Delivered> {
        let Retained { element, pid, .. } = self.acting(handle)?;
        let read = match self.server.read(element, SLICE_MS) {
            Slice::Read(Some(read)) if read.role == popups::ROLE => {
                return self.choose_option(element, &read, text);
            }
            Slice::Read(Some(read)) => read,
            Slice::Read(None) => return Err(Refusal::bare(EngineCode::StaleRef)),
            Slice::Hung => return Err(Refusal::bare(EngineCode::AxFailed)),
        };
        let in_page = match self.server.is_in_page(element, SLICE_MS) {
            None if !TEXT_ROLES.contains(&read.role.as_str()) => Some(false),
            known => known,
        };
        if read.focused != Some(true) && in_page.ok_or(Refusal::bare(EngineCode::AxFailed))? {
            return Err(unsupported());
        }
        let answer = self
            .server
            .set(element, "AXValue", AxValue::Text(text.to_owned()));
        // A focused control that may lie in a page is held to the page's rule.
        if in_page != Some(false) {
            // The app may have taken a write it did not answer in time.
            if answer != AxStatus::Unanswered {
                status(answer)?;
            }
            return self.landed(element, pid, text);
        }
        status(answer)
    }

    /// Whether the `text` written to the web control `element` landed there: it shows it, and it is
    /// still the focused element of `pid`. Its own value alone proves nothing when it held `text`
    /// before.
    fn landed(&mut self, element: Element, pid: u32, text: &str) -> BackendResult<Delivered> {
        self.reported(element, text)?;
        if self.server.focused(pid, SLICE_MS) == Some(element) {
            Ok(ONE)
        } else {
            Err(Refusal::bare(EngineCode::AxUnconfirmed))
        }
    }

    /// `selectText`: writes `AXSelectedTextRange`.
    ///
    /// # Errors
    /// As [`Self::perform`].
    pub fn select_text(
        &mut self,
        handle: AxHandle,
        location: u32,
        length: u32,
    ) -> BackendResult<Delivered> {
        let element = self.acting(handle)?.element;
        status(self.server.set(
            element,
            "AXSelectedTextRange",
            AxValue::Range { location, length },
        ))
    }
}
