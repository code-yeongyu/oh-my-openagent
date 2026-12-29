//! The sway `Global` stop path: a sway IPC connection subscribed to binding events answers
//! `poll_stop` with whether a binding whose modifiers and symbol match the stop chord ran
//! since the last poll. sway emits binding events only for bindings the user's config
//! declares, so the honest setup is one `bindsym` line matching the chord - for the default
//! chord:
//!
//! ```sway
//! bindsym Ctrl+Alt+Shift+Escape exec true
//! ```
//!
//! The session polls between units, so the listener carries no thread and no heartbeat of
//! its own; a socket the compositor closed, or a frame that never completed, reads
//! `StopPathUnavailable`, and the supervisor's re-arm then asks the backend for a fresh listener.

use omo_computer_core::backend::{BackendResult, Refusal, StopListener};
use omo_computer_core::error::EngineCode;
use omo_computer_safety::protected::Chord;
use serde::Deserialize;
use std::io::Write as _;

use crate::sway::EventsSocket;

/// The name `capabilities().stopPath.listener` carries for this listener.
pub(crate) const LISTENER: &str = "sway-binding";

/// The chord's modifiers as sway's `event_state_mask` names them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Modifier {
    Ctrl,
    Alt,
    Shift,
    Meta,
}

/// The chord as a sway `bindsym` declares it: a modifier set and one keysym.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BindChord {
    modifiers: Vec<Modifier>,
    symbol: String,
}

impl BindChord {
    /// The chord `text` in the session's canonical spelling, or `None` when its key has no
    /// keysym a `bindsym` could declare.
    #[must_use]
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let canonical = Chord::parse(text)?.canonical();
        let mut modifiers = Vec::new();
        let mut symbol = None;
        for part in canonical.split('+') {
            match part {
                "ctrl" => modifiers.push(Modifier::Ctrl),
                "alt" => modifiers.push(Modifier::Alt),
                "shift" => modifiers.push(Modifier::Shift),
                "cmd" | "win" => modifiers.push(Modifier::Meta),
                key => {
                    symbol = Some(keysym(key)?);
                    break;
                }
            }
        }
        modifiers.sort_unstable();
        modifiers.dedup();
        Some(Self {
            modifiers,
            symbol: symbol?,
        })
    }

    /// Whether a sway binding event matches: keyboard bindings only, the same modifier set
    /// and the same symbol.
    #[must_use]
    pub(crate) fn matches(&self, event: &BindingEvent) -> bool {
        let Some(binding) = event.binding() else {
            return false;
        };
        if binding.input_type.as_deref() != Some("keyboard") {
            return false;
        }
        if binding.symbol.as_deref() != Some(self.symbol.as_str()) {
            return false;
        }
        let mut seen = Vec::with_capacity(binding.event_state_mask.len());
        for name in &binding.event_state_mask {
            // An unrecognized modifier (Mod2, Mod3...) is not part of the chord, so the
            // binding does not match exactly.
            match modifier(name) {
                Some(modifier) => seen.push(modifier),
                None => return false,
            }
        }
        seen.sort_unstable();
        seen.dedup();
        seen == self.modifiers
    }
}

/// The XKB keysym name of a canonical chord key, where a `bindsym` can name it.
fn keysym(key: &str) -> Option<String> {
    let named = match key {
        "escape" => "Escape",
        "enter" => "Return",
        "delete" => "Delete",
        "tab" => "Tab",
        "space" => "space",
        "backspace" => "BackSpace",
        "insert" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" | "page_up" => "Page_Up",
        "pagedown" | "page_down" => "Page_Down",
        "up" => "Up",
        "down" => "Down",
        "left" => "Left",
        "right" => "Right",
        "printscreen" | "print" => "Print",
        "numlock" => "Num_Lock",
        other => {
            if let Some(number) = other.strip_prefix('f') {
                if let Ok(number) = number.parse::<u8>() {
                    if (1..=24).contains(&number) {
                        return Some(format!("F{number}"));
                    }
                }
            }
            let mut characters = other.chars();
            return match (characters.next(), characters.next()) {
                (Some(character), None) if character.is_ascii_alphanumeric() => {
                    Some(character.to_string())
                }
                _ => None,
            };
        }
    };
    Some(named.to_owned())
}

/// sway's `event_state_mask` names, in the chord's terms.
fn modifier(name: &str) -> Option<Modifier> {
    match name {
        "Shift" | "shift" => Some(Modifier::Shift),
        "Control" | "Ctrl" | "ctrl" => Some(Modifier::Ctrl),
        "Alt" | "Mod1" => Some(Modifier::Alt),
        "Super" | "Logo" | "Win" | "Mod4" => Some(Modifier::Meta),
        _ => None,
    }
}

/// One binding event; sway nests the binding fields under `binding`, older revisions
/// flattened them, so both shapes parse.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub(crate) struct BindingEvent {
    #[serde(default)]
    binding: Option<BindingFields>,
    #[serde(flatten)]
    flat: BindingFields,
}

impl BindingEvent {
    fn binding(&self) -> Option<BindingFields> {
        self.binding
            .clone()
            .or_else(|| (!self.flat.is_empty()).then(|| self.flat.clone()))
    }
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
struct BindingFields {
    #[serde(default)]
    event_state_mask: Vec<String>,
    #[serde(default)]
    symbol: Option<String>,
    #[serde(default)]
    input_type: Option<String>,
}

impl BindingFields {
    fn is_empty(&self) -> bool {
        self.event_state_mask.is_empty() && self.symbol.is_none() && self.input_type.is_none()
    }
}

/// The sway binding kill switch: one subscribed socket, polled by the session.
pub(crate) struct SwayBindListener {
    socket: EventsSocket,
    chord: BindChord,
}

impl SwayBindListener {
    pub(crate) const fn new(socket: EventsSocket, chord: BindChord) -> Self {
        Self { socket, chord }
    }
}

impl StopListener for SwayBindListener {
    /// `true` when a binding matching the armed chord ran since the last poll. An event
    /// that is not a keyboard binding, or does not parse, never latches a stop.
    ///
    /// # Errors
    /// `StopPathUnavailable` when the compositor closed the socket, the framing broke, or a
    /// frame that started never completed.
    fn poll_stop(&mut self) -> BackendResult<bool> {
        let frames = self.socket.drain().map_err(|error| {
            let _ = writeln!(
                std::io::stderr(),
                "omo-computer-backend-wayland: stop listener: {error}"
            );
            Refusal::bare(EngineCode::StopPathUnavailable)
        })?;
        Ok(frames.into_iter().any(|payload| {
            serde_json::from_slice::<BindingEvent>(&payload)
                .map(|event| self.chord.matches(&event))
                .unwrap_or(false)
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peers::sway::FakeSway;

    const MATCHING: &str = r#"{"change":"run","binding":{"input_type":"keyboard","symbol":"Escape","command":"true","event_state_mask":["Shift","Control","Mod1"]}}"#;

    fn chord(text: &str) -> BindChord {
        BindChord::parse(text).expect("an armable chord")
    }

    fn event(json: &str) -> BindingEvent {
        serde_json::from_str(json).expect("a binding event")
    }

    #[test]
    fn a_chord_parses_into_modifiers_and_a_keysym() {
        let default = chord("ctrl+alt+shift+escape");
        assert_eq!(
            default.modifiers,
            [Modifier::Ctrl, Modifier::Alt, Modifier::Shift]
        );
        assert_eq!(default.symbol, "Escape");
        assert_eq!(
            chord(" Shift+Ctrl+Opt+Esc "),
            default,
            "every spelling of the chord arms the same binding"
        );
        let meta = chord("cmd+super+q");
        assert_eq!(
            meta.modifiers,
            [Modifier::Meta],
            "cmd and win are one sway modifier"
        );
        assert_eq!(meta.symbol, "q");
        assert_eq!(chord("ctrl+f5").symbol, "F5");
        assert_eq!(chord("alt+pageup").symbol, "Page_Up");
        assert_eq!(chord("shift+return").symbol, "Return");
    }

    #[test]
    fn chords_without_exactly_one_keysym_are_unarmable() {
        for text in [
            "ctrl+alt", "", "ctrl+a+b", "ctrl+", "ctrl+é", "ctrl+f25", "ctrl+f0", "ctrl++",
        ] {
            assert!(BindChord::parse(text).is_none(), "{text:?}");
        }
    }

    #[test]
    fn a_nested_binding_event_matches_the_chord() {
        assert!(chord("ctrl+alt+shift+escape").matches(&event(MATCHING)));
        assert!(!chord("ctrl+alt+shift+a").matches(&event(MATCHING)));
    }

    #[test]
    fn a_flat_binding_event_matches_its_chord() {
        let flat = r#"{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Mod1","Control","Shift"]}"#;
        assert!(chord("ctrl+alt+shift+escape").matches(&event(flat)));
    }

    #[test]
    fn a_mismatched_modifier_set_symbol_or_input_type_does_not_match() {
        let expected = chord("ctrl+alt+shift+escape");
        let mouse = r#"{"binding":{"input_type":"mouse","symbol":"Escape","event_state_mask":["Shift","Control","Mod1"]}}"#;
        assert!(
            !expected.matches(&event(mouse)),
            "a mouse binding is not the chord"
        );
        let other_symbol = r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Shift","Control","Mod1"],"command":"x"}}"#;
        assert!(
            expected.matches(&event(other_symbol)),
            "an extra field is harmless"
        );
        let missing_shift = r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Control","Mod1"]}}"#;
        assert!(!expected.matches(&event(missing_shift)));
        let extra_mod2 = r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Shift","Control","Mod1","Mod2"]}}"#;
        assert!(
            !expected.matches(&event(extra_mod2)),
            "an unrecognized modifier is not the chord"
        );
        let super_instead = r#"{"binding":{"input_type":"keyboard","symbol":"Escape","event_state_mask":["Shift","Control","Mod4"]}}"#;
        assert!(!expected.matches(&event(super_instead)));
        assert!(chord("ctrl+shift+win+escape").matches(&event(super_instead)));
        let no_binding = r#"{"change":"tick"}"#;
        assert!(!expected.matches(&event(no_binding)));
    }

    fn listener(sway: &FakeSway, chord: &str) -> SwayBindListener {
        let socket = EventsSocket::subscribe(&sway.path, &["binding"]).expect("subscribed");
        SwayBindListener::new(socket, BindChord::parse(chord).expect("chord"))
    }

    #[test]
    fn the_listener_latches_once_per_matching_event_and_never_on_another() {
        let sway = FakeSway::start();
        let mut listener = listener(&sway, "ctrl+alt+shift+escape");
        assert!(!listener.poll_stop().expect("a wake with no event"));
        sway.send_binding_event(
            r#"{"binding":{"input_type":"keyboard","symbol":"a","event_state_mask":["Control"]}}"#,
        );
        assert!(!listener.poll_stop().expect("another binding never latches"));
        sway.send_binding_event(MATCHING);
        assert!(listener.poll_stop().expect("the chord latches"));
        assert!(!listener.poll_stop().expect("and only since the last poll"));
        sway.send_binding_event(MATCHING);
        sway.send_binding_event(MATCHING);
        assert!(listener.poll_stop().expect("two matches read as one stop"));
    }

    #[test]
    fn an_unparseable_event_never_latches() {
        let sway = FakeSway::start();
        let mut listener = listener(&sway, "ctrl+alt+shift+escape");
        sway.send_raw(&crate::peers::sway::sway_frame(
            crate::sway::event::BINDING,
            b"not json",
        ));
        assert!(!listener
            .poll_stop()
            .expect("a frame whose payload is not JSON is ignored"));
    }

    #[test]
    fn a_closed_socket_reads_stop_path_unavailable() {
        let sway = FakeSway::start();
        let mut listener = listener(&sway, "ctrl+alt+shift+escape");
        sway.close_subscriber();
        assert_eq!(
            listener.poll_stop().unwrap_err(),
            Refusal::bare(EngineCode::StopPathUnavailable)
        );
    }

    #[test]
    fn a_stop_that_arrived_before_the_socket_closed_latches_before_the_path_fails() {
        let sway = FakeSway::start();
        let mut listener = listener(&sway, "ctrl+alt+shift+escape");
        sway.send_binding_event(MATCHING);
        sway.close_subscriber();
        assert!(
            listener
                .poll_stop()
                .expect("the chord that arrived before the closure"),
            "a stop already on the wire is never lost to the closure"
        );
        assert_eq!(
            listener.poll_stop().unwrap_err(),
            Refusal::bare(EngineCode::StopPathUnavailable),
            "the closure surfaces on the next poll"
        );
    }
}
