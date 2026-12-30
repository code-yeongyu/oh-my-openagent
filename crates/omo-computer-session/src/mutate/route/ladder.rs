//! Only pre-send facts enter this decision. A delivery outcome cannot request a new route.
use omo_computer_core::backend::{Refusal, Route, WindowRouteFacts};
use omo_computer_core::capabilities::{BackgroundBasis, BackgroundReach, Capabilities, InputMode};
use omo_computer_core::error::{EngineCode, Reason};
use omo_computer_core::listing::WindowInfo;
use omo_computer_core::methods::Method;
use omo_computer_core::params::Delivery;
use omo_computer_core::report::{self, Escalation};
use omo_computer_core::settings::ToolkitClass;

pub(super) struct Window<'a> {
    pub info: &'a WindowInfo,
    pub facts: WindowRouteFacts,
    pub toolkit: Option<ToolkitClass>,
    pub user_in_sibling: bool,
}

impl Window<'_> {
    fn background(&self, method: Method, caps: &Capabilities) -> Result<Route, Reason> {
        // A semantic operation needs neither a visible point nor the key window.
        if matches!(
            method,
            Method::AxPerform | Method::AxSetValue | Method::MenuSelect
        ) {
            return caps
                .input_modes
                .contains(&InputMode::Ax)
                .then_some(Route::Ax)
                .ok_or(Reason::Toolkit);
        }
        if self.facts.unaddressable {
            return Err(Reason::WaylandWindowTargeting);
        }
        if self.user_in_sibling {
            return Err(Reason::UserActiveInTarget);
        }
        if method == Method::Move
            || (method == Method::Drag && self.facts.cross_window)
            || (method == Method::Scroll && !self.facts.wheel)
        {
            return Err(Reason::PointerHw);
        }
        // A drag begins with the same press as a click.
        if matches!(method, Method::Click | Method::Drag)
            && (self.facts.raises_window || self.facts.opens_surface)
        {
            return Err(Reason::ProviderSelfActivates);
        }
        let keyboard = matches!(
            method,
            Method::Press
                | Method::TypeText
                | Method::Type
                | Method::KeyChord
                | Method::KeyDown
                | Method::KeyUp
                | Method::HoldKeys
        );
        match self.toolkit {
            Some(ToolkitClass::CanvasGl) => return Err(Reason::CanvasGl),
            Some(ToolkitClass::PointerHw) if !keyboard => return Err(Reason::PointerHw),
            Some(ToolkitClass::QtXcb) if keyboard => return Err(Reason::QtCoreKeyboard),
            Some(ToolkitClass::ChromiumElectron) => return Err(Reason::ChromiumElectron),
            _ => {}
        }
        if !caps.background_window_input
            || !caps.window_input.available
            || matches!(
                caps.background_window_input_basis,
                BackgroundBasis::None | BackgroundBasis::Unverified
            )
            || !matches!(
                caps.background_reach,
                BackgroundReach::Full | BackgroundReach::PointerOnly
            )
            || self.info.minimized
            || caps
                .toolkit_routes
                .learned
                .iter()
                .any(|r| r.key == self.info.app_key)
        {
            return Err(Reason::Toolkit);
        }
        if keyboard {
            if caps.background_reach != BackgroundReach::Full
                || !caps.input_modes.contains(&InputMode::Keyboard)
                || !(self.info.focused || self.facts.key_window || self.facts.key_primeable)
            {
                return Err(Reason::KeyRouteUnproven);
            }
        } else if !caps.input_modes.contains(&InputMode::Pointer) {
            return Err(Reason::PointerHw);
        }
        // A window-addressed event does not depend on placement or occlusion.
        Ok(Route::BackgroundWindow {
            window: self.info.id.clone(),
        })
    }
}

pub(super) fn decide(
    method: Method,
    delivery: Option<Delivery>,
    window: &Window<'_>,
    caps: &Capabilities,
    authorized: bool,
) -> Result<(Route, Option<Escalation>), Refusal> {
    if delivery == Some(Delivery::Foreground) {
        return Ok((Route::ForegroundHid, None));
    }
    match window.background(method, caps) {
        Ok(route) => Ok((route, None)),
        Err(reason) if delivery.is_none() && authorized => Ok((
            Route::ForegroundHid,
            Some(Escalation {
                from: report::Route::BackgroundWindow,
                reason: reason.wire().to_owned(),
            }),
        )),
        Err(reason) => Err(Refusal::new(EngineCode::BackgroundUnavailable, reason)),
    }
}

#[cfg(test)]
mod tests;
