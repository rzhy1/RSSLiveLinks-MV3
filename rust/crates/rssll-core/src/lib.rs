//! Platform-independent logic shared by native tests and the browser WASM adapter.

pub mod bookmarks;
pub mod config;
pub mod diff;
pub mod discovery;
pub mod model;
pub mod parser;
pub mod state;
pub mod retention;

pub use bookmarks::{plan_bookmark_updates, BookmarkAction, BookmarkItem, BookmarkNode, BookmarkPlan};
pub use config::{merge_config_plan, replace_config_plan, ConfigMergePlan, ReplaceConfigPlan};
pub use diff::{content_fingerprint, diff_items};
pub use discovery::{detect_content_format, is_likely_feed_content, normalize_url};
pub use model::{FeedItem, FeedMetadata, ItemDiff, ItemDiffStats, ParsedFeed};
pub use parser::{parse_feed, FeedParseError};
pub use state::{calculate_expire_time_ms, count_seen_states, next_request_generation, proxy_preference_after_result, proxy_request_decision, retry_delay_ms, seen_state_transition, stale_request_threshold_ms, ProxyDecision, SeenCounts, SeenTransition};
pub use retention::{add_deleted_state, add_deleted_states, merge_seen_states, trim_deleted_states, trim_feed_items, TrimmedDeletedStates, TrimmedFeedItems};

/// Reproduces the existing JavaScript sha256Sync compatibility hash.
///
/// Despite its historical name, the JavaScript implementation is a 32-bit
/// rolling string hash, not SHA-256. It iterates UTF-16 code units and stores
/// the result as sync_<absolute-hex>_<UTF-16-length>.
pub fn source_hash(text: &str) -> String {
    let mut hash: i32 = 0;
    for unit in text.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(unit));
    }
    let absolute = i64::from(hash).abs();
    let utf16_len = text.encode_utf16().count();
    format!("sync_{absolute:x}_{utf16_len}")
}

#[cfg(test)]
mod tests {
    use super::source_hash;

    #[test]
    fn matches_existing_javascript_ascii_vectors() {
        assert_eq!(source_hash(""), "sync_0_0");
        assert_eq!(source_hash("a"), "sync_61_1");
        assert_eq!(source_hash("abc"), "sync_17862_3");
        assert_eq!(source_hash("<rss><channel/></rss>"), "sync_6a5ab683_21");
    }

    #[test]
    fn matches_javascript_utf16_code_unit_semantics() {
        assert_eq!(source_hash("你好"), "sync_9f61d_2");
        assert_eq!(source_hash("😀"), "sync_1b0d63_2");
        assert_eq!(source_hash("A😀B"), "sync_3642b5e_4");
    }

    #[test]
    fn handles_javascript_signed_integer_overflow() {
        let input = "feed-content-".repeat(10_000);
        assert!(source_hash(&input).starts_with("sync_"));
        assert!(source_hash(&input).ends_with(&format!("_{}", input.encode_utf16().count())));
    }
}
