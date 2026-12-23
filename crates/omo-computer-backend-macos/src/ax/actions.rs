//! AX actions on refs and the value-verb ladder: `press` falls back AXPress -> AXConfirm ->
//! AXPick; `setValue` writes `AXValue`, which the session reads back; `selectText` writes the
//! selected range. An act the app did not answer may have happened and is never sent again. Every act first re-checks the ref's window identity, so a ref from before a relaunch
//! answers `StaleRef{identity_changed}` with nothing sent.

use omo_computer_core::ax::{AxHandle, Slice, SLICE_MS};
use omo_computer_core::backend::{BackendResult, Delivered, Refusal, Semantic, SettleSource};
use omo_computer_core::error::{EngineCode, Reason};

use super::popups;
use super::reader::MacAx;
use super::seam::{AxServer, AxStatus, AxValue, Element};

pub(super) const ONE: Delivered = Delivered { count: 1, of: 1 };

/// The controls whose value is a text the user could type.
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
    fn acting(&mut self, handle: AxHandle) -> BackendResult<Element> {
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
        Ok(retained.element)
    }

    /// A semantic action on a ref.
    ///
    /// # Errors
    /// `StaleRef` for a dead or re-identified ref, `AxUnsupported{perform_unsupported}` when no
    /// rung of the ladder is supported, `AxFailed` when the app refused, `AxUnconfirmed` when it did
    /// not answer.
    pub fn perform(&mut self, handle: AxHandle, action: &Semantic) -> BackendResult<Delivered> {
        let element = self.acting(handle)?;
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
    /// # Errors
    /// As [`Self::perform`]; for a popup button `AxUnconfirmed` when it does not report the option,
    /// `AmbiguousTarget` or `InvalidTarget` when the text does not name one enabled option.
    pub fn set_value(&mut self, handle: AxHandle, text: &str) -> BackendResult<Delivered> {
        let element = self.acting(handle)?;
        let is_unfocused = match self.server.read(element, SLICE_MS) {
            Slice::Read(Some(read)) if read.role == popups::ROLE => {
                return self.choose_option(element, &read, text);
            }
            Slice::Read(Some(read)) => {
                TEXT_ROLES.contains(&read.role.as_str()) && read.focused == Some(false)
            }
            Slice::Read(None) => return Err(Refusal::bare(EngineCode::StaleRef)),
            Slice::Hung => return Err(Refusal::bare(EngineCode::AxFailed)),
        };
        if is_unfocused {
            self.focus_first(element)?;
        }
        status(
            self.server
                .set(element, "AXValue", AxValue::Text(text.to_owned())),
        )
    }

    /// A web page puts a value into the field that has the focus, whichever field it was sent to, and answers
    /// that all went well. So a field without the focus gets it first, and nothing is written before it
    /// says that it has it. The focus moves inside the app's own window. A control that takes no focus
    /// belongs to no page.
    fn focus_first(&mut self, element: Element) -> BackendResult<()> {
        match self.server.set(element, "AXFocused", AxValue::Bool(true)) {
            AxStatus::Unsupported => return Ok(()),
            AxStatus::Done => {}
            other => return status(other).map(|_| ()),
        }
        let until = self.server.now_ms().saturating_add(popups::STEP_MS);
        let mut last = false;
        loop {
            let read = self.server.read(element, SLICE_MS);
            if matches!(read, Slice::Read(Some(read)) if read.focused == Some(true)) {
                return Ok(());
            }
            if last {
                return Err(Refusal::bare(EngineCode::AxFailed));
            }
            let event = self.wait_event(until);
            last = !matches!(event, Ok(Some(_))) || self.server.now_ms() >= until;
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
        let element = self.acting(handle)?;
        status(self.server.set(
            element,
            "AXSelectedTextRange",
            AxValue::Range { location, length },
        ))
    }
}
