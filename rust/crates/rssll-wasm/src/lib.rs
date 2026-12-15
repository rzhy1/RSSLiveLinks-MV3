use std::collections::HashMap;
use wasm_bindgen::prelude::*;

use rssll_core::{detect_content_format, diff_items, is_likely_feed_content, merge_config_plan, replace_config_plan, normalize_url, parse_feed, plan_bookmark_updates, add_deleted_state, add_deleted_states, merge_seen_states, trim_deleted_states, trim_feed_items, BookmarkItem, BookmarkNode, FeedItem};
use rssll_core::{calculate_expire_time_ms, count_seen_states, next_request_generation, proxy_preference_after_result, proxy_request_decision, retry_delay_ms, seen_state_transition, stale_request_threshold_ms};

/// Returns the legacy-compatible source hash used by existing Feed records.
#[wasm_bindgen]
pub fn source_hash(text: &str) -> String {
    rssll_core::source_hash(text)
}

/// Parses RSS, Atom or JSON Feed and returns a normalized JSON payload.
#[wasm_bindgen]
pub fn parse_feed_json(
    source: &str,
    feed_url: &str,
    existing_favicon_url: Option<String>,
) -> Result<String, JsValue> {
    let parsed = parse_feed(source, feed_url, existing_favicon_url.as_deref())
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    serde_json::to_string(&parsed).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Applies the existing Feed item-diff rules to JSON data supplied by the JS adapter.
#[wasm_bindgen]
pub fn diff_items_json(
    old_guids_json: &str,
    old_items_json: &str,
    new_items_json: &str,
    update_cycle_id: f64,
) -> Result<String, JsValue> {
    let old_guids: Vec<String> = serde_json::from_str(old_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let old_items: HashMap<String, FeedItem> = serde_json::from_str(old_items_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let new_items: Vec<FeedItem> = serde_json::from_str(new_items_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let diff = diff_items(&old_guids, &old_items, new_items, update_cycle_id.max(0.0) as u64);
    serde_json::to_string(&diff).map_err(|error| JsValue::from_str(&error.to_string()))
}




#[wasm_bindgen]
pub fn detect_content_format_wasm(content: &str) -> String {
    detect_content_format(content).to_owned()
}

#[wasm_bindgen]
pub fn is_likely_feed_content_wasm(content: &str) -> bool {
    is_likely_feed_content(content)
}

#[wasm_bindgen]
pub fn normalize_url_wasm(value: &str) -> String {
    normalize_url(value)
}




#[wasm_bindgen]
pub fn add_deleted_state_json(
    deleted_guids_json: &str,
    deleted_states_json: &str,
    deleted_count: u32,
    guid: &str,
    state: u8,
) -> Result<String, JsValue> {
    let guids: Vec<String> = serde_json::from_str(deleted_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let states: serde_json::Value = serde_json::from_str(deleted_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let result = add_deleted_state(&guids, &states, deleted_count as usize, guid, state);
    serde_json::to_string(&result).map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen]
pub fn add_deleted_states_json(deleted_guids_json: &str, deleted_states_json: &str, deleted_count: u32, entries_json: &str) -> Result<String, JsValue> {
    let guids: Vec<String> = serde_json::from_str(deleted_guids_json).map_err(|error| JsValue::from_str(&error.to_string()))?;
    let states: serde_json::Value = serde_json::from_str(deleted_states_json).map_err(|error| JsValue::from_str(&error.to_string()))?;
    let entries: Vec<(String, u8)> = serde_json::from_str(entries_json).map_err(|error| JsValue::from_str(&error.to_string()))?;
    let result = add_deleted_states(&guids, &states, deleted_count as usize, &entries);
    serde_json::to_string(&result).map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen]
pub fn merge_seen_states_json(
    deleted_states_json: &str,
    current_states_json: &str,
) -> Result<String, JsValue> {
    let deleted: serde_json::Value = serde_json::from_str(deleted_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let current: serde_json::Value = serde_json::from_str(current_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let merged = merge_seen_states(&deleted, &current);
    serde_json::to_string(&merged).map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen]
pub fn trim_feed_items_json(
    item_guids_json: &str,
    items_by_guid_json: &str,
    max_items: f64,
) -> Result<String, JsValue> {
    let guids: Vec<String> = serde_json::from_str(item_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let items: serde_json::Value = serde_json::from_str(items_by_guid_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let trimmed = trim_feed_items(&guids, &items, max_items);
    serde_json::to_string(&trimmed).map_err(|error| JsValue::from_str(&error.to_string()))
}

#[wasm_bindgen]
pub fn trim_deleted_states_json(
    deleted_guids_json: &str,
    deleted_states_json: &str,
    deleted_count: u32,
    size: f64,
) -> Result<String, JsValue> {
    let guids: Vec<String> = serde_json::from_str(deleted_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let states: serde_json::Value = serde_json::from_str(deleted_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let trimmed = trim_deleted_states(&guids, &states, deleted_count as usize, size);
    serde_json::to_string(&trimmed).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Normalizes replacement settings and seen-state data; JS retains persistence and callbacks.
#[wasm_bindgen]
pub fn replace_config_plan_json(incoming_config_json: &str) -> Result<String, JsValue> {
    let incoming: serde_json::Value = serde_json::from_str(incoming_config_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let plan = replace_config_plan(&incoming).map_err(|error| JsValue::from_str(&error))?;
    serde_json::to_string(&plan).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Computes the existing mergeConfig result without writing browser localStorage.
#[wasm_bindgen]
pub fn merge_config_plan_json(
    current_options_json: &str,
    current_seen_states_json: &str,
    incoming_config_json: &str,
    existing_urls_json: &str,
) -> Result<String, JsValue> {
    let current_options: serde_json::Value = serde_json::from_str(current_options_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let current_seen_states: serde_json::Value = serde_json::from_str(current_seen_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let incoming_config: serde_json::Value = serde_json::from_str(incoming_config_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let existing_urls: Vec<String> = serde_json::from_str(existing_urls_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let plan = merge_config_plan(&current_options, &current_seen_states, &incoming_config, &existing_urls)
        .map_err(|error| JsValue::from_str(&error))?;
    serde_json::to_string(&plan).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Produces bookmark create/move/update/delete operations; JS executes Chrome APIs.
#[wasm_bindgen]
pub fn plan_bookmark_updates_json(items_json: &str, bookmarks_json: &str) -> Result<String, JsValue> {
    let items: Vec<BookmarkItem> = serde_json::from_str(items_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let bookmarks: Vec<BookmarkNode> = serde_json::from_str(bookmarks_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let plan = plan_bookmark_updates(&items, &bookmarks);
    serde_json::to_string(&plan).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Recomputes unread/unseen counters from the persisted GUID and seen-state maps.
#[wasm_bindgen]
pub fn count_seen_states_json(item_guids_json: &str, seen_states_json: &str) -> Result<String, JsValue> {
    let guids: Vec<String> = serde_json::from_str(item_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let states: HashMap<String, u8> = serde_json::from_str(seen_states_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let counts = count_seen_states(&guids, &states);
    serde_json::to_string(&counts).map_err(|error| JsValue::from_str(&error.to_string()))
}

/// Calculates one seen/read state transition; JavaScript remains responsible for callbacks.
#[wasm_bindgen]
pub fn seen_state_transition_json(current: u8, operation: &str) -> String {
    serde_json::to_string(&seen_state_transition(current, operation)).unwrap_or_else(|_| "{}".into())
}

#[wasm_bindgen]
pub fn calculate_expire_time_ms_wasm(
    updated_ms: f64,
    pub_date_ms: Option<f64>,
    feed_ttl_minutes: f64,
    default_ttl_minutes: f64,
    refresh_minutes: Option<f64>,
    now_ms: f64,
) -> f64 {
    calculate_expire_time_ms(
        updated_ms as i64,
        pub_date_ms.map(|value| value as i64),
        feed_ttl_minutes as i64,
        default_ttl_minutes as i64,
        refresh_minutes,
        now_ms as i64,
    ) as f64
}

#[wasm_bindgen]
pub fn retry_delay_ms_wasm(fail_count: u32, normal_delay_ms: f64) -> f64 {
    retry_delay_ms(fail_count, normal_delay_ms as i64) as f64
}

#[wasm_bindgen]
pub fn stale_request_threshold_ms_wasm(timeout_seconds: f64) -> f64 {
    stale_request_threshold_ms(timeout_seconds as i64) as f64
}

#[wasm_bindgen]
pub fn next_request_generation_wasm(current: f64) -> f64 {
    next_request_generation(current.max(0.0) as u64) as f64
}

#[wasm_bindgen]
pub fn proxy_request_decision_json(prefer_proxy: bool, proxy_loads: u32) -> String {
    serde_json::to_string(&proxy_request_decision(prefer_proxy, proxy_loads)).unwrap_or_else(|_| "{}".into())
}

#[wasm_bindgen]
pub fn proxy_preference_after_result_json(prefer_proxy: bool, proxy_loads: u32, used_proxy: bool) -> String {
    serde_json::to_string(&proxy_preference_after_result(prefer_proxy, proxy_loads, used_proxy))
        .unwrap_or_else(|_| "{}".into())
}

/// Exposes a stable adapter version for startup diagnostics and parity checks.
#[wasm_bindgen]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[cfg(test)]
mod tests {
    use super::{core_version, diff_items_json, parse_feed_json, source_hash};

    #[test]
    fn adapter_delegates_to_the_shared_core() {
        assert_eq!(source_hash("abc"), "sync_17862_3");
        assert_eq!(core_version(), "0.1.0");
    }








    #[test]
    fn deleted_seen_state_helpers_are_exposed_to_javascript() {
        let added = super::add_deleted_state_json(r#"["old"]"#, r#"{"old":1}"#, 1, "new", 2).unwrap();
        assert!(added.contains("\"deletedCount\":2"));
        let merged = super::merge_seen_states_json(r#"{"old":1}"#, r#"{"old":2,"new":1}"#).unwrap();
        assert!(merged.contains("\"old\":2"));
    }

    #[test]
    fn retention_helpers_are_exposed_to_javascript() {
        let trimmed = super::trim_feed_items_json(
            r#"["a","b","c"]"#,
            r#"{"a":{},"b":{},"c":{}}"#,
            1.0,
        ).unwrap();
        assert!(trimmed.contains("\"itemsSize\":2"));
        let deleted = super::trim_deleted_states_json(
            r#"["a","a","b"]"#,
            r#"{"a":1,"b":2}"#,
            2,
            1.0,
        ).unwrap();
        assert!(deleted.contains("\"deletedCount\":1"));
    }

    #[test]
    fn replacement_config_normalizer_is_available_to_javascript() {
        let plan = super::replace_config_plan_json(
            r#"{"id":"RSS Live Links","options":{"maxItems":20}}"#
        ).unwrap();
        assert!(plan.contains("\"maxItems\":20"));
        assert!(plan.contains("\"hasSeenStates\":false"));
    }

    #[test]
    fn config_merge_plan_is_exposed_to_javascript() {
        let plan = super::merge_config_plan_json(
            r#"{"subscriptions":[{"url":"https://example.com/a"}]}"#,
            "{}",
            r#"{"id":"RSS Live Links","options":{"subscriptions":[{"url":"https://example.com/b"}]},"seenStates":{}}"#,
            r#"["https://example.com/a"]"#,
        ).unwrap();
        assert!(plan.contains("\"mods\":true"));
        assert!(plan.contains("\"seenStatesChanged\":true"));
    }

    #[test]
    fn discovery_helpers_are_exposed_to_javascript() {
        assert_eq!(super::detect_content_format_wasm("<rss><channel/></rss>"), "rss");
        assert!(super::is_likely_feed_content_wasm("<rss><channel><item/></channel></rss>"));
        assert_eq!(super::normalize_url_wasm("http://EXAMPLE.com/a/"), "https://example.com/a");
    }

    #[test]
    fn bookmark_plan_is_available_to_javascript() {
        let plan = super::plan_bookmark_updates_json(
            r#"[{"bookmarkId":"a","modified":true,"title":"A"}]"#,
            r#"[{"id":"a","title":"Old"}]"#,
        ).unwrap();
        assert!(plan.contains("\"toDo\":1"));
        assert!(plan.contains("\"kind\":\"update\""));
    }

    #[test]
    fn state_helpers_are_exposed_to_javascript() {
        let counts = super::count_seen_states_json(r#"["a","b"]"#, r#"{"a":1}"#).unwrap();
        assert!(counts.contains("\"unseenCount\":1"));
        assert!(counts.contains("\"unreadCount\":2"));
        let transition = super::seen_state_transition_json(0, "setRead");
        assert!(transition.contains("\"unreadDelta\":-1"));
        assert_eq!(super::retry_delay_ms_wasm(2, 3_600_000.0), 120_000.0);
    }

    #[test]
    fn parser_and_diff_are_exposed_as_json_contracts() {
        let parsed = parse_feed_json(
            r#"{"title":"Example","items":[{"id":"one","title":"One"}]}"#,
            "https://example.com/feed.json",
            None,
        ).unwrap();
        assert!(parsed.contains("\"feedTitle\":\"Example\""));
        let diff = diff_items_json("[]", "{}", r#"[{"guid":"one","title":"One","description":""}]"#, 0.0).unwrap();
        assert!(diff.contains("\"additions\":1"));
    }
}
