use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigMergePlan {
    pub options: Value,
    pub seen_states: Value,
    pub mods: bool,
    pub seen_states_changed: bool,
}


#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceConfigPlan {
    pub options: Value,
    pub seen_states: Value,
    pub has_seen_states: bool,
}

/// Normalizes an imported replacement config while leaving persistence to JavaScript.
pub fn replace_config_plan(incoming_config: &Value) -> Result<ReplaceConfigPlan, String> {
    if incoming_config.get("id").and_then(Value::as_str) != Some("RSS Live Links") {
        return Err("Invalid configuration file".into());
    }
    let mut options = Map::new();
    options.insert("subscriptions".into(), Value::Array(Vec::new()));
    options.insert("groups".into(), Value::Object(Map::new()));
    if let Some(imported_options) = incoming_config.get("options").and_then(Value::as_object) {
        for (key, value) in imported_options {
            options.insert(key.clone(), value.clone());
        }
    }
    let imported_seen_states = incoming_config.get("seenStates");
    let has_seen_states = imported_seen_states.is_some_and(is_truthy);
    let seen_states = if has_seen_states {
        imported_seen_states.cloned().unwrap_or(Value::Null)
    } else {
        Value::Object(Map::new())
    };
    Ok(ReplaceConfigPlan {
        options: Value::Object(options),
        seen_states,
        has_seen_states,
    })
}

/// Plans the existing mergeConfig behavior without mutating browser storage.
pub fn merge_config_plan(
    current_options: &Value,
    current_seen_states: &Value,
    incoming_config: &Value,
    existing_urls: &[String],
) -> Result<ConfigMergePlan, String> {
    if incoming_config.get("id").and_then(Value::as_str) != Some("RSS Live Links") {
        return Err("Invalid configuration file".into());
    }

    let current_subscriptions = current_options
        .get("subscriptions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut subscriptions = current_subscriptions;
    let existing: HashSet<&str> = existing_urls.iter().map(String::as_str).collect();
    let mut mods = false;

    if let Some(value) = incoming_config.get("options").and_then(|options| options.get("subscriptions")) {
        if is_truthy(value) {
            let incoming = value.as_array().ok_or_else(|| "Configuration subscriptions must be an array".to_owned())?;
            for feed in incoming {
                let url = feed.get("url").and_then(Value::as_str);
                if !url.is_some_and(|url| existing.contains(url)) {
                    subscriptions.push(feed.clone());
                    mods = true;
                }
            }
        }
    }

    let mut seen_states = current_seen_states.as_object().cloned().unwrap_or_default();
    let seen_states_changed = incoming_config.get("seenStates").is_some_and(is_truthy);
    if seen_states_changed {
        if let Some(incoming_states) = incoming_config.get("seenStates").and_then(Value::as_object) {
            for (url, state) in incoming_states {
                if seen_states.get(url).map_or(true, Value::is_null) {
                    seen_states.insert(url.clone(), state.clone());
                }
            }
        } else if let Some(incoming_states) = incoming_config.get("seenStates").and_then(Value::as_array) {
            for (index, state) in incoming_states.iter().enumerate() {
                let key = index.to_string();
                if seen_states.get(&key).map_or(true, Value::is_null) {
                    seen_states.insert(key, state.clone());
                }
            }
        }
    }

    let mut options = Map::new();
    options.insert("subscriptions".into(), Value::Array(subscriptions));
    let groups = current_options.get("groups").cloned().unwrap_or_else(|| Value::Object(Map::new()));
    options.insert("groups".into(), groups);
    Ok(ConfigMergePlan {
        options: Value::Object(options),
        seen_states: Value::Object(seen_states),
        mods,
        seen_states_changed,
    })
}

fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|number| number != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::merge_config_plan;
    use serde_json::json;


    #[test]
    fn replacement_config_keeps_default_groups_and_detects_missing_seen_states() {
        let plan = super::replace_config_plan(&json!({
            "id":"RSS Live Links",
            "options":{"subscriptions":[{"url":"https://example.com"}],"maxItems":50}
        })).unwrap();
        assert_eq!(plan.options["groups"], json!({}));
        assert_eq!(plan.options["maxItems"], 50);
        assert!(!plan.has_seen_states);
        assert_eq!(plan.seen_states, json!({}));
    }

    #[test]
    fn merges_only_missing_subscriptions_and_seen_states() {
        let current_options = json!({
            "subscriptions": [{"url":"https://example.com/a","name":"A"}],
            "groups": {"old": "group"}
        });
        let current_seen = json!({
            "https://example.com/a": {"item-1": 2},
            "https://example.com/b": null
        });
        let incoming = json!({
            "id": "RSS Live Links",
            "options": {"subscriptions": [
                {"url":"https://example.com/a","name":"Duplicate"},
                {"url":"https://example.com/b","name":"B"},
                {"url":"https://example.com/c","name":"C"}
            ]},
            "seenStates": {
                "https://example.com/a": {"item-2": 1},
                "https://example.com/b": {"item-3": 2}
            }
        });
        let plan = merge_config_plan(
            &current_options,
            &current_seen,
            &incoming,
            &["https://example.com/a".into()],
        ).unwrap();
        assert!(plan.mods);
        assert!(plan.seen_states_changed);
        assert_eq!(plan.options["groups"], json!({"old": "group"}));
        assert_eq!(plan.options["subscriptions"].as_array().unwrap().len(), 3);
        assert_eq!(plan.seen_states["https://example.com/a"]["item-1"], 2);
        assert_eq!(plan.seen_states["https://example.com/b"]["item-3"], 2);
    }

    #[test]
    fn rejects_wrong_config_id_and_non_array_subscriptions() {
        assert!(merge_config_plan(&json!({}), &json!({}), &json!({"id":"wrong"}), &[]).is_err());
        assert!(merge_config_plan(
            &json!({"subscriptions":[]}),
            &json!({}),
            &json!({"id":"RSS Live Links","options":{"subscriptions":{}}}),
            &[]
        ).is_err());
    }

    #[test]
    fn accepts_empty_config_arrays_without_creating_subscription_modifications() {
        let plan = merge_config_plan(
            &json!({"subscriptions":[]}),
            &json!({}),
            &json!({"id":"RSS Live Links","options":{"subscriptions":[]},"seenStates":{}}),
            &[],
        ).unwrap();
        assert!(!plan.mods);
        assert!(plan.seen_states_changed);
    }
}
