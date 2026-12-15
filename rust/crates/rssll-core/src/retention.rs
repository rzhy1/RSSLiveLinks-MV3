use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimmedFeedItems {
    pub item_guids: Vec<String>,
    pub items_by_guid: Value,
    pub items_size: usize,
    pub trimmed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimmedDeletedStates {
    pub deleted_guids: Vec<String>,
    pub deleted_states: Value,
    pub deleted_count: usize,
    pub trimmed: bool,
}


pub fn add_deleted_state(deleted_guids: &[String], deleted_states: &Value, deleted_count: usize, guid: &str, state: u8) -> TrimmedDeletedStates {
    add_deleted_states(deleted_guids, deleted_states, deleted_count, &[(guid.to_owned(), state)])
}

/// Adds multiple deleted-item states in one pass to avoid repeated JSON round trips.
pub fn add_deleted_states(deleted_guids: &[String], deleted_states: &Value, deleted_count: usize, entries: &[(String, u8)]) -> TrimmedDeletedStates {
    let mut guids = deleted_guids.to_vec();
    let mut states = deleted_states.as_object().cloned().unwrap_or_default();
    let mut count = deleted_count;
    for (guid, state) in entries {
        if *state == 0 { continue; }
        if states.get(guid).map_or(true, |value| !is_truthy(value)) { count += 1; }
        guids.insert(0, guid.clone());
        states.insert(guid.clone(), Value::from(*state));
    }
    TrimmedDeletedStates { deleted_guids: guids, deleted_states: Value::Object(states), deleted_count: count, trimmed: false }
}

pub fn merge_seen_states(deleted_states: &Value, current_states: &Value) -> Value {
    let mut merged = deleted_states.as_object().cloned().unwrap_or_default();
    if let Some(current) = current_states.as_object() {
        for (guid, state) in current {
            merged.insert(guid.clone(), state.clone());
        }
    }
    Value::Object(merged)
}

pub fn trim_feed_items(
    item_guids: &[String],
    items_by_guid: &Value,
    max_items: f64,
) -> TrimmedFeedItems {
    let original_map = items_by_guid.as_object().cloned().unwrap_or_default();
    if !max_items.is_finite() || max_items < 0.0 {
        return TrimmedFeedItems {
            item_guids: item_guids.to_vec(),
            items_by_guid: Value::Object(original_map),
            items_size: item_guids.len(),
            trimmed: false,
        };
    }
    let limit = (max_items.max(1.0) * 2.0).floor() as usize;
    if item_guids.len() <= limit {
        return TrimmedFeedItems {
            item_guids: item_guids.to_vec(),
            items_by_guid: Value::Object(original_map),
            items_size: item_guids.len(),
            trimmed: false,
        };
    }
    let kept_guids: Vec<String> = item_guids.iter().take(limit).cloned().collect();
    let mut kept_items = Map::new();
    for guid in &kept_guids {
        if let Some(item) = original_map.get(guid) {
            if is_truthy(item) {
                kept_items.insert(guid.clone(), item.clone());
            }
        }
    }
    let items_size = kept_guids.len();
    TrimmedFeedItems {
        item_guids: kept_guids,
        items_by_guid: Value::Object(kept_items),
        items_size,
        trimmed: true,
    }
}

pub fn trim_deleted_states(
    deleted_guids: &[String],
    deleted_states: &Value,
    deleted_count: usize,
    size: f64,
) -> TrimmedDeletedStates {
    let states = deleted_states.as_object().cloned().unwrap_or_default();
    if (deleted_count as f64) <= size && (deleted_guids.len() as f64) <= size * 1.5 {
        return TrimmedDeletedStates {
            deleted_guids: deleted_guids.to_vec(),
            deleted_states: Value::Object(states),
            deleted_count,
            trimmed: false,
        };
    }
    let mut kept_guids = Vec::new();
    let mut kept_states = Map::new();
    let mut seen = HashSet::new();
    for guid in deleted_guids {
        if (kept_guids.len() as f64) >= size.ceil() {
            break;
        }
        if !guid.is_empty() && seen.insert(guid.clone()) {
            if let Some(state) = states.get(guid) {
                if is_truthy(state) {
                    kept_guids.push(guid.clone());
                    kept_states.insert(guid.clone(), state.clone());
                }
            }
        }
    }
    let deleted_count = kept_guids.len();
    TrimmedDeletedStates {
        deleted_guids: kept_guids,
        deleted_states: Value::Object(kept_states),
        deleted_count,
        trimmed: true,
    }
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
    use super::{trim_deleted_states, trim_feed_items};
    use serde_json::json;


    #[test]
    fn deleted_state_add_and_merge_preserve_existing_feed_precedence() {
        let added = super::add_deleted_state(
            &["old".into()],
            &json!({"old":1}),
            1,
            "new",
            2,
        );
        assert_eq!(added.deleted_guids, vec!["new", "old"]);
        assert_eq!(added.deleted_count, 2);
        let merged = super::merge_seen_states(
            &json!({"gone":2,"same":1}),
            &json!({"same":2,"live":1}),
        );
        assert_eq!(merged, json!({"gone":2,"same":2,"live":1}));
    }

    #[test]
    fn feed_item_retention_keeps_only_the_newest_twice_the_display_limit() {
        let guids = vec!["a".into(), "b".into(), "c".into(), "d".into(), "e".into()];
        let items = json!({
            "a":{"guid":"a"},
            "b":{"guid":"b"},
            "c":{"guid":"c"},
            "d":{"guid":"d"},
            "e":{"guid":"e"}
        });
        let trimmed = trim_feed_items(&guids, &items, 2.0);
        assert_eq!(trimmed.item_guids, vec!["a", "b", "c", "d"]);
        assert_eq!(trimmed.items_size, 4);
        assert!(trimmed.items_by_guid.get("e").is_none());
    }

    #[test]
    fn unlimited_and_invalid_item_limits_do_not_trim() {
        let guids = vec!["a".into(), "b".into(), "c".into()];
        let items = json!({"a":{"guid":"a"},"b":{"guid":"b"},"c":{"guid":"c"}});
        assert_eq!(trim_feed_items(&guids, &items, -1.0).item_guids.len(), 3);
        assert_eq!(trim_feed_items(&guids, &items, f64::NAN).item_guids.len(), 3);
    }

    #[test]
    fn deleted_seen_state_retention_keeps_newest_unique_valid_entries() {
        let guids = vec!["a".into(), "a".into(), "b".into(), "missing".into(), "c".into()];
        let states = json!({"a":1,"b":2,"c":1});
        let trimmed = trim_deleted_states(&guids, &states, 3, 2.0);
        assert_eq!(trimmed.deleted_guids, vec!["a", "b"]);
        assert_eq!(trimmed.deleted_count, 2);
        assert_eq!(trimmed.deleted_states, json!({"a":1,"b":2}));
    }
}
