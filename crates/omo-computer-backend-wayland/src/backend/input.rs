//! Native events follow focus. A background route must never fall through to them.
use super::keyboard::Typing;
use super::{
    Backend, BackendResult, Delivered, Route, Service, TaggedInput, WaylandBackend, NO_DISPLAY,
    NO_INPUT, NO_TARGETING,
};
use omo_computer_core::intervention::{scalars, TextDelivery};

impl WaylandBackend {
    pub(super) fn post(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        let seat = self.seat.as_mut().ok_or(NO_DISPLAY)?;
        if route != Route::ForegroundHid {
            return Err(NO_TARGETING);
        }
        let Service::Sway(native) = &mut seat.service else {
            return Err(NO_INPUT);
        };
        native
            .pointer
            .as_mut()
            .ok_or(NO_INPUT)?
            .post(&input.event, &seat.screens.displays())
    }
    pub(super) fn type_text(
        &mut self,
        text: &str,
        route: Route,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        let of = scalars(text);
        let refused = |why| TextDelivery {
            sent: 0,
            of,
            refusal: Some(why),
            interrupted: false,
        };
        let stopped = TextDelivery {
            sent: 0,
            of,
            refusal: None,
            interrupted: true,
        };
        let Ok(seat) = self.seat() else {
            return refused(NO_DISPLAY);
        };
        if route != Route::ForegroundHid {
            return refused(NO_TARGETING);
        }
        if !matches!(&seat.service,Service::Sway(n) if n.keyboard) {
            return refused(NO_INPUT);
        }
        if text.is_empty() {
            return TextDelivery {
                interrupted: false,
                ..stopped
            };
        }
        if interrupt(self) {
            return stopped;
        }
        let Some(Service::Sway(native)) = self.seat.as_mut().map(|s| &mut s.service) else {
            return refused(NO_INPUT);
        };
        let mut typing = match Typing::start(native.runner.as_mut(), text) {
            Ok(child) => child,
            Err(why) => return refused(why),
        };
        loop {
            match typing.poll() {
                Ok(Some(sent)) => {
                    return TextDelivery {
                        sent,
                        interrupted: false,
                        ..stopped
                    }
                }
                Err(why) => return refused(why),
                Ok(None) => {
                    if interrupt(self) {
                        typing.kill();
                        return stopped;
                    }
                }
            }
        }
    }
}
