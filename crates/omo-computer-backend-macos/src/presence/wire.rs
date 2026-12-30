use super::PresenceFault;
use omo_computer_core::results::CursorTraceAction;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub(super) enum Update<'a> {
    Start {
        colour: &'a str,
        stop: &'a str,
        look: serde_json::Value,
    },
    Draw {
        display: u32,
        x: f64,
        y: f64,
        action: CursorTraceAction,
    },
    Lease {
        active: bool,
    },
}

#[derive(Serialize)]
pub(super) struct Request<'a> {
    pub seq: u64,
    #[serde(flatten)]
    pub update: Update<'a>,
}

/// The mark as the helper reads it back from the view it drew.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DrawnMark {
    pub display: u32,
    pub x: f64,
    pub y: f64,
    pub colour: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reply {
    pub seq: u64,
    pub pid: u32,
    pub time_ms: u64,
    pub lease: bool,
    pub mark: Option<DrawnMark>,
    pub panels: Vec<PanelFacts>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PanelFacts {
    display: u32,
    window: u32,
    width: f64,
    height: f64,
    nonactivating: bool,
    ignores_mouse: bool,
    all_spaces: bool,
    transient: bool,
    visible: bool,
}

/// One display's panel, its size in backing pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Panel {
    pub window: u32,
    width: f64,
    height: f64,
}

impl Panel {
    pub fn contains(self, x: f64, y: f64) -> bool {
        (0.0..self.width).contains(&x) && (0.0..self.height).contains(&y)
    }
}

/// The panels by display.
///
/// # Errors
/// [`PresenceFault::Surface`] when one could take focus or input, stay behind on a Space, or
/// shares its display or window number.
pub(super) fn panels(facts: &[PanelFacts]) -> Result<BTreeMap<u32, Panel>, PresenceFault> {
    let mut windows = BTreeSet::new();
    let mut panels = BTreeMap::new();
    for fact in facts {
        let passive = fact.nonactivating && fact.ignores_mouse;
        let everywhere = fact.all_spaces && fact.transient && fact.visible;
        let panel = Panel {
            window: fact.window,
            width: fact.width,
            height: fact.height,
        };
        if !passive
            || !everywhere
            || fact.window == 0
            || !windows.insert(fact.window)
            || panels.insert(fact.display, panel).is_some()
        {
            return Err(PresenceFault::Surface);
        }
    }
    if panels.is_empty() {
        return Err(PresenceFault::Surface);
    }
    Ok(panels)
}
