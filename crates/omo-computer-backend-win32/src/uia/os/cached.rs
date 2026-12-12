//! The cache request and the [`Props`] one cached element carries. Every value here comes from
//! the cache, so building a node costs no request beyond the one `BuildUpdatedCache`.

use omo_computer_core::listing::Rect;
use uiautomation::core::UICacheRequest;
use uiautomation::types::UIProperty;
use uiautomation::variants::Value;
use uiautomation::{UIAutomation, UIElement};
use windows::Win32::UI::Accessibility::{
    IUIAutomationCacheRequest, TreeScope_Children, TreeScope_Element,
};

use crate::uia::seam::Props;

const CACHED: [UIProperty; 22] = [
    UIProperty::ControlType,
    UIProperty::ClassName,
    UIProperty::Name,
    UIProperty::HelpText,
    UIProperty::AutomationId,
    UIProperty::IsEnabled,
    UIProperty::HasKeyboardFocus,
    UIProperty::IsPassword,
    UIProperty::ValueValue,
    UIProperty::SelectionItemIsSelected,
    UIProperty::ExpandCollapseExpandCollapseState,
    UIProperty::ToggleToggleState,
    UIProperty::IsRangeValuePatternAvailable,
    UIProperty::AriaProperties,
    UIProperty::BoundingRectangle,
    UIProperty::RuntimeId,
    UIProperty::IsInvokePatternAvailable,
    UIProperty::IsTogglePatternAvailable,
    UIProperty::IsExpandCollapsePatternAvailable,
    UIProperty::IsSelectionItemPatternAvailable,
    UIProperty::IsValuePatternAvailable,
    UIProperty::IsScrollItemPatternAvailable,
];

const PATTERNS: [(UIProperty, &str); 7] = [
    (UIProperty::IsInvokePatternAvailable, "Invoke"),
    (UIProperty::IsTogglePatternAvailable, "Toggle"),
    (
        UIProperty::IsExpandCollapsePatternAvailable,
        "ExpandCollapse",
    ),
    (UIProperty::IsSelectionItemPatternAvailable, "SelectionItem"),
    (UIProperty::IsValuePatternAvailable, "Value"),
    (UIProperty::IsScrollItemPatternAvailable, "ScrollItem"),
    (UIProperty::IsRangeValuePatternAvailable, "RangeValue"),
];

/// The request: [`CACHED`] on the element and its raw-view children.
pub fn request(client: &UIAutomation) -> uiautomation::Result<UICacheRequest> {
    let request = client.create_cache_request()?;
    for property in CACHED {
        request.add_property(property)?;
    }
    request.set_tree_filter(client.create_true_condition()?)?;
    let raw: &IUIAutomationCacheRequest = request.as_ref();
    let scope =
        windows::Win32::UI::Accessibility::TreeScope(TreeScope_Element.0 | TreeScope_Children.0);
    // SAFETY: a COM call on a live cache request this thread created; `scope` is a valid
    // TreeScope bit combination (Element | Children).
    unsafe { raw.SetTreeScope(scope)? };
    Ok(request)
}

fn value(element: &UIElement, property: UIProperty) -> Option<Value> {
    element
        .get_cached_property_value(property)
        .ok()?
        .get_value()
        .ok()
}

fn text(element: &UIElement, property: UIProperty) -> Option<String> {
    match value(element, property) {
        Some(Value::STRING(text)) if !text.is_empty() => Some(text),
        _ => None,
    }
}

fn flag(element: &UIElement, property: UIProperty) -> Option<bool> {
    match value(element, property) {
        Some(Value::BOOL(flag)) => Some(flag),
        _ => None,
    }
}

fn int(element: &UIElement, property: UIProperty) -> Option<i32> {
    match value(element, property) {
        Some(Value::I4(int) | Value::INT(int)) => Some(int),
        _ => None,
    }
}

fn bounds(element: &UIElement) -> Option<Rect> {
    let rect = element.get_cached_bounding_rectangle().ok()?;
    let width = rect.get_right().checked_sub(rect.get_left())?;
    let height = rect.get_bottom().checked_sub(rect.get_top())?;
    (width > 0 && height > 0).then(|| Rect {
        x: f64::from(rect.get_left()),
        y: f64::from(rect.get_top()),
        width: f64::from(width),
        height: f64::from(height),
    })
}

/// FNV-1a over the `RuntimeId` parts.
fn runtime_id(element: &UIElement) -> Option<u64> {
    let Some(Value::ArrayI4(parts)) = value(element, UIProperty::RuntimeId) else {
        return None;
    };
    Some(
        parts
            .iter()
            .flat_map(|p| p.to_le_bytes())
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            }),
    )
}

/// The properties of a cached element whose cached children number `child_count`.
pub fn props(element: &UIElement, child_count: u32) -> Props {
    let expanded = match int(element, UIProperty::ExpandCollapseExpandCollapseState) {
        Some(0) => Some(false),
        Some(1 | 2) => Some(true),
        _ => None,
    };
    let toggled = match int(element, UIProperty::ToggleToggleState) {
        Some(0) => Some(false),
        Some(1) => Some(true),
        _ => None,
    };
    Props {
        control_type: element
            .get_cached_control_type()
            .map(|t| t.to_string())
            .unwrap_or_default(),
        class_name: text(element, UIProperty::ClassName),
        name: text(element, UIProperty::Name),
        help_text: text(element, UIProperty::HelpText),
        automation_id: text(element, UIProperty::AutomationId),
        value: text(element, UIProperty::ValueValue),
        enabled: flag(element, UIProperty::IsEnabled),
        focused: flag(element, UIProperty::HasKeyboardFocus),
        password: flag(element, UIProperty::IsPassword).unwrap_or(false),
        selected: flag(element, UIProperty::SelectionItemIsSelected)
            .filter(|_| flag(element, UIProperty::IsSelectionItemPatternAvailable) == Some(true)),
        expanded,
        toggled,
        range_value: flag(element, UIProperty::IsRangeValuePatternAvailable).unwrap_or(false),
        aria_properties: text(element, UIProperty::AriaProperties),
        patterns: PATTERNS
            .iter()
            .filter(|(property, _)| flag(element, *property) == Some(true))
            .map(|(_, name)| (*name).to_owned())
            .collect(),
        bounds: bounds(element),
        child_count,
        runtime_id: runtime_id(element),
    }
}
