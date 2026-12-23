use std::fs;

use serde_json::json;

use super::super::{telemetry_schema, telemetry_schema_text, Observation, TELEMETRY_SCHEMA_PATH};

#[test]
fn schema_rejects_free_form_strings_and_unknown_members() {
    let valid = json!({
        "kind": "route",
        "route": "background_window",
        "escalation": "none",
        "outcome": "delivered",
    });
    assert!(serde_json::from_value::<Observation>(valid).is_ok());
    let lease = json!({"kind": "lease_end", "reason": "display_release"});
    assert!(serde_json::from_value::<Observation>(lease).is_ok());

    for rejected in [
        json!({"kind": "route", "route": "background_window", "escalation": "none", "outcome": "delivered", "title": "Untitled - Notes"}),
        json!({"kind": "lease_end", "reason": "display_release", "title": "Untitled - Notes"}),
        json!({"kind": "window", "title": "Untitled - Notes"}),
        json!({"kind": "route", "route": "Untitled - Notes", "escalation": "none", "outcome": "delivered"}),
        json!({"kind": "route", "route": "background_window", "escalation": "Untitled - Notes", "outcome": "delivered"}),
        json!({"kind": "route", "route": "background_window", "escalation": "none", "outcome": "Untitled - Notes"}),
        json!({"kind": "lease_end", "reason": "Untitled - Notes"}),
    ] {
        assert!(
            serde_json::from_value::<Observation>(rejected.clone()).is_err(),
            "schema accepted free-form input: {rejected}"
        );
    }

    let schema = telemetry_schema();
    assert_closed_schema(&schema, "root");
    assert_eq!(
        definitions(&schema, "RouteKind"),
        json!([
            "ax",
            "background_window",
            "background_pid",
            "foreground_hid"
        ])
    );
    assert_eq!(
        definitions(&schema, "EscalationReason"),
        json!([
            "none",
            "toolkit",
            "user_active_in_target",
            "pointer_hw",
            "provider_self_activates",
            "canvas_gl",
            "qt_core_keyboard",
            "chromium_electron",
            "key_route_unproven",
            "other"
        ])
    );
    assert_eq!(
        definitions(&schema, "LeaseEndReason"),
        json!([
            "released",
            "display_release",
            "locked",
            "presence_lost",
            "stopped",
            "escaped",
            "takeover",
            "cancelled",
            "idle",
            "deadline",
            "guard_blind"
        ])
    );
}

fn definitions(schema: &serde_json::Value, name: &str) -> serde_json::Value {
    schema["$defs"][name]["enum"].clone()
}

fn assert_closed_schema(value: &serde_json::Value, at: &str) {
    match value {
        serde_json::Value::Object(map) => {
            if map.get("type") == Some(&json!("string")) {
                let closed = map.get("enum").is_some_and(serde_json::Value::is_array)
                    || map.contains_key("const");
                assert!(closed, "{at}: a free-form string is allowed");
            }
            if map.get("type") == Some(&json!("object")) && map.contains_key("properties") {
                assert_eq!(
                    map.get("additionalProperties"),
                    Some(&json!(false)),
                    "{at}: unknown members are allowed"
                );
            }
            for (key, child) in map {
                assert_closed_schema(child, &format!("{at}.{key}"));
            }
        }
        serde_json::Value::Array(items) => {
            for (index, child) in items.iter().enumerate() {
                assert_closed_schema(child, &format!("{at}[{index}]"));
            }
        }
        _ => {}
    }
}

#[test]
fn the_committed_telemetry_schema_is_fresh() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(TELEMETRY_SCHEMA_PATH);
    let generated = telemetry_schema_text();
    if std::env::var("OMO_COMPUTER_UPDATE_SCHEMA").as_deref() == Ok("1") {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create schema dir");
        }
        fs::write(&path, &generated).expect("write telemetry schema");
    }
    let committed = fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(
        committed, generated,
        "regenerate with OMO_COMPUTER_UPDATE_SCHEMA=1 cargo test -p omo-computer-session the_committed_telemetry_schema_is_fresh"
    );
}
