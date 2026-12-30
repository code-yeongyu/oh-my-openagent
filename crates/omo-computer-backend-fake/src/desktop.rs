//! `Backend` for the fake: listings, capture and the one input sink, all scripted. Each
//! trait method delegates to the module that owns its behaviour.

use omo_computer_core::backend::{
    Backend, BackendResult, CaptureOptions, Delivered, EpochSource, FrameBytes, PermissionProbe,
    Presence, Route, StopListener, TaggedInput, Target, WindowFilter, WindowList,
};
use omo_computer_core::capabilities::Capabilities;
use omo_computer_core::intervention::{InterventionSource, TextDelivery};
use omo_computer_core::results::DisplayInfo;

use crate::backend::FakeBackend;

mod capture;
mod foreground;
mod geometry;
mod input;
mod launcher;
mod listing;
mod session;

pub use capture::MAX_COMPOSITE_PIXELS;

impl Backend for FakeBackend {
    fn capabilities(&self) -> Capabilities {
        self.scripted_capabilities()
    }

    fn windows(&mut self, filter: &WindowFilter) -> BackendResult<WindowList> {
        self.list_windows(filter)
    }

    fn displays(&mut self) -> BackendResult<Vec<DisplayInfo>> {
        self.list_displays()
    }

    fn capture(&mut self, target: &Target, options: &CaptureOptions) -> BackendResult<FrameBytes> {
        self.capture_frame(target, options)
    }

    fn quiet_suspect(&self, window: &str) -> bool {
        self.lock()
            .scenario
            .quiet_suspect_windows
            .iter()
            .any(|id| id == window)
    }

    fn window_route_facts(
        &self,
        window: &str,
        points: &[omo_computer_core::params::Point],
    ) -> omo_computer_core::backend::WindowRouteFacts {
        let state = self.lock();
        let role = state
            .scenario
            .hit_at
            .iter()
            .find(|hit| points.iter().any(|p| p.x == hit.x && p.y == hit.y))
            .map(|hit| hit.role.as_str());
        omo_computer_core::backend::WindowRouteFacts {
            key_window: state
                .windows
                .iter()
                .find(|w| w.id == window)
                .is_some_and(|target| {
                    state
                        .windows
                        .iter()
                        .all(|w| w.pid != target.pid || w.id == window)
                }),
            raises_window: matches!(role, Some("titlebar" | "toolbar")),
            opens_surface: matches!(role, Some("menu" | "popup")),
            wheel: !state.scenario.background_wheel_refused,
            ..Default::default()
        }
    }

    fn post_input(&mut self, input: &TaggedInput, route: Route) -> BackendResult<Delivered> {
        let sent = self.record_input(input, &route)?;
        if matches!(input.event, omo_computer_core::backend::InputEvent::Text(_)) {
            return Ok(sent);
        }
        let stall = {
            let mut state = self.lock();
            state.posted += 1;
            state.unit_sent();
            let posted = state.posted;
            state.scenario.input_stall.filter(|s| s.after == posted)
        };
        if let Some(stall) = stall {
            self.stall(stall, &mut |fake| fake.cancel.is_requested());
        }
        Ok(sent)
    }

    fn holds(&mut self) -> Box<dyn omo_computer_core::backend::Holds> {
        Box::new(crate::handles::FakeHolds::new(
            self.shared.clone(),
            self.sink.clone(),
        ))
    }

    fn stop_listener(&mut self) -> BackendResult<Box<dyn StopListener>> {
        self.scripted_stop_listener()
    }

    fn probe_permissions(&self) -> PermissionProbe {
        session::granted_permissions()
    }

    fn epoch_source(&mut self) -> Box<dyn EpochSource> {
        self.scripted_epoch_source()
    }

    fn foreground(
        &mut self,
    ) -> Option<&mut dyn omo_computer_core::backend::foreground::Foreground> {
        Some(self)
    }

    fn launcher(&mut self) -> Option<&mut dyn omo_computer_core::backend::launcher::AppLauncher> {
        Some(self)
    }

    fn presence(&mut self) -> Option<Box<dyn Presence>> {
        self.scripted_presence()
    }

    fn intervention(&self) -> Option<&dyn InterventionSource> {
        Some(self)
    }

    fn post_text(
        &mut self,
        text: &str,
        route: Route,
        tag: u64,
        interrupt: &mut dyn FnMut(&mut dyn Backend) -> bool,
    ) -> TextDelivery {
        self.type_interruptible(text, route, tag, interrupt)
    }

    fn ax_reader(&mut self) -> Option<&mut dyn omo_computer_core::ax::AxReader> {
        Some(self)
    }

    fn ax_actor(&mut self) -> Option<&mut dyn omo_computer_core::ax::AxActor> {
        Some(self)
    }

    // --- Row 21: the scripted code identity per pid and the fake host's consent view. ---

    fn code_identity(&self, pid: u32) -> Option<omo_computer_core::listing::CodeIdentity> {
        FakeBackend::code_identity(self, pid)
    }

    fn executable_path(&self, pid: u32) -> Option<String> {
        FakeBackend::executable_path(self, pid)
    }

    /// R70av: the fake arms any chord the consent view names (only the stop chord's source is
    /// under test here; a backend's own refusal is the core default's).
    fn set_stop_chord(
        &mut self,
        chord: Option<&str>,
    ) -> omo_computer_core::backend::BackendResult<()> {
        let refused = chord.is_some_and(|chord| {
            self.lock()
                .scenario
                .unarmable_stop_chords
                .iter()
                .any(|c| c.eq_ignore_ascii_case(chord))
        });
        if refused {
            return Err(omo_computer_core::backend::Refusal::new(
                omo_computer_core::error::EngineCode::StopPathUnavailable,
                omo_computer_core::error::Reason::Deaf,
            ));
        }
        Ok(())
    }

    fn platform(&self) -> Option<omo_computer_core::report::Platform> {
        use omo_computer_core::report::Platform;
        Some(match self.persona {
            crate::Persona::Macos => Platform::Macos,
            crate::Persona::X11 => Platform::X11,
            crate::Persona::Wayland => Platform::Wayland,
            crate::Persona::Win32 => Platform::Windows,
        })
    }

    fn self_chain(&self) -> Option<Vec<u32>> {
        Some(self.self_set())
    }

    fn host_consent(&self) -> Option<serde_json::Value> {
        self.scripted_host_consent()
    }

    fn watch_cancel(&mut self, cancel: omo_computer_core::backend::cancel::Cancel) {
        self.cancel = cancel;
    }

    fn clock(&self) -> Option<&dyn omo_computer_core::backend::BackendClock> {
        Some(self)
    }

    fn reduced_motion(&self) -> bool {
        self.lock().scenario.reduced_motion
    }

    fn settle_source(&mut self) -> Option<Box<dyn omo_computer_core::backend::SettleSource>> {
        Some(Box::new(crate::settle_source::FakeSettleSource::new(
            self.shared.clone(),
            self.clock.clone(),
        )))
    }
}

#[cfg(test)]
mod addressed_tests;
#[cfg(test)]
mod extent_tests;
#[cfg(test)]
mod tests;
