use std::collections::HashMap;
use wasm_bindgen::prelude::*;

use rssll_core::{diff_items, parse_feed, FeedItem};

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
    update_cycle_id: u64,
) -> Result<String, JsValue> {
    let old_guids: Vec<String> = serde_json::from_str(old_guids_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let old_items: HashMap<String, FeedItem> = serde_json::from_str(old_items_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let new_items: Vec<FeedItem> = serde_json::from_str(new_items_json)
        .map_err(|error| JsValue::from_str(&error.to_string()))?;
    let diff = diff_items(&old_guids, &old_items, new_items, update_cycle_id);
    serde_json::to_string(&diff).map_err(|error| JsValue::from_str(&error.to_string()))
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
    fn parser_and_diff_are_exposed_as_json_contracts() {
        let parsed = parse_feed_json(
            r#"{"title":"Example","items":[{"id":"one","title":"One"}]}"#,
            "https://example.com/feed.json",
            None,
        ).unwrap();
        assert!(parsed.contains("\"feedTitle\":\"Example\""));
        let diff = diff_items_json("[]", "{}", r#"[{"guid":"one","title":"One","description":""}]"#, 0).unwrap();
        assert!(diff.contains("\"additions\":1"));
    }
}
