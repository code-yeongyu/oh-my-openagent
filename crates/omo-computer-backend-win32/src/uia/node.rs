//! One cached read as the observation model's node, and the loading predicate.

use omo_computer_core::ax::{AxHandle, Evidence, NativeObject, NodeRead};
use omo_computer_core::observation::BusyIndicator;

use super::seam::Props;

fn present(field: Option<String>) -> Option<String> {
    field.filter(|text| !text.is_empty())
}

/// The node the walk sees; a password field's value is never read out.
#[must_use]
pub fn node(handle: AxHandle, props: Props) -> NodeRead {
    let value = if props.password {
        None
    } else {
        present(props.value)
    };
    let title = present(props.name);
    let description = present(props.help_text);
    NodeRead {
        handle: Some(handle),
        object: Some(NativeObject(props.runtime_id.unwrap_or(handle.0))),
        evidence: Evidence::of(title.is_some(), value.is_some(), description.is_some()),
        role: props.control_type,
        native_role: present(props.class_name),
        title,
        description,
        value,
        native_id: present(props.automation_id),
        enabled: props.enabled,
        focused: props.focused,
        selected: props.selected,
        expanded: props.expanded,
        checked: props.toggled,
        secure: props.password,
        actions: props.patterns,
        bounds: props.bounds,
        child_count: props.child_count,
    }
}

/// The loading indicator one element shows: ARIA `busy=true`, a progress ring or spinner
/// class, or a progress bar without `RangeValue` (indeterminate).
#[must_use]
pub fn indicator(props: &Props) -> Option<BusyIndicator> {
    let aria_busy = props
        .aria_properties
        .as_deref()
        .is_some_and(|aria| aria.split(';').any(|pair| pair.trim() == "busy=true"));
    let class = props
        .class_name
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if aria_busy {
        Some(BusyIndicator::AxBusy)
    } else if class.contains("progressring") || class.contains("spinner") {
        Some(BusyIndicator::Spinner)
    } else if props.control_type == "ProgressBar" && !props.range_value {
        Some(BusyIndicator::Progress)
    } else {
        None
    }
}
