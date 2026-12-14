use crate::model::{FeedItem, ItemDiff, ItemDiffStats};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Matches the current feedWorker.js FNV-1a fingerprint over UTF-16 code units.
pub fn content_fingerprint(item: &FeedItem) -> String {
    let source = format!(
        "{}\u{1}{}\u{1}{}",
        item.title.as_deref().unwrap_or(""),
        item.url.as_deref().unwrap_or(""),
        item.description
    );
    let mut hash: u32 = 2_166_136_261;
    for unit in source.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(16_777_619);
    }
    format!("{hash:x}")
}

/// Reproduces feedWorker.js processItems semantics without browser dependencies.
pub fn diff_items(
    old_guids: &[String],
    old_items: &HashMap<String, FeedItem>,
    new_items: Vec<FeedItem>,
    update_cycle_id: u64,
) -> ItemDiff {
    let mut item_guids = Vec::with_capacity(new_items.len());
    let mut items_by_guid: BTreeMap<String, FeedItem> = BTreeMap::new();
    let mut stats = ItemDiffStats::default();

    for mut item in new_items {
        if item.guid.is_empty() {
            continue;
        }
        if let Some(existing) = items_by_guid.get(&item.guid) {
            // The first occurrence keeps the original GUID. Compare against it
            // before creating a fingerprint-suffixed key, otherwise a repeated
            // copy of the first item is incorrectly inserted a second time.
            if content_fingerprint(existing) == content_fingerprint(&item) {
                continue;
            }
            let key = format!("{}#{}", item.guid, content_fingerprint(&item));
            if items_by_guid.contains_key(&key) {
                continue;
            }
            item.guid = key;
        }

        if let Some(old) = old_items.get(&item.guid) {
            if old.title != item.title
                || old.url != item.url
                || old.description != item.description
            {
                stats.mods += 1;
                item.modified = Some(true);
            }
        } else {
            stats.additions += 1;
            item.added = Some(true);
        }
        item_guids.push(item.guid.clone());
        items_by_guid.insert(item.guid.clone(), item);
    }

    let current: HashSet<&str> = item_guids.iter().map(String::as_str).collect();
    let deleted_items: Vec<String> = old_guids
        .iter()
        .filter(|guid| !current.contains(guid.as_str()))
        .cloned()
        .collect();
    stats.deletions = deleted_items.len();
    // Current JavaScript implementation deliberately does not detect moves.
    stats.moves = 0;

    let changed = stats.additions > 0 || stats.deletions > 0 || stats.mods > 0;
    ItemDiff {
        changed,
        metadata_changed: !changed,
        update_cycle_id: update_cycle_id.saturating_add(1),
        item_guids,
        items_by_guid,
        deleted_items,
        stats,
    }
}

#[cfg(test)]
mod tests {
    use super::{content_fingerprint, diff_items};
    use crate::model::FeedItem;
    use std::collections::HashMap;

    fn item(guid: &str, title: &str, url: &str, description: &str) -> FeedItem {
        FeedItem {
            guid: guid.into(),
            title: Some(title.into()),
            url: Some(url.into()),
            description: description.into(),
            pub_date: None,
            added: None,
            modified: None,
        }
    }

    #[test]
    fn fingerprint_matches_javascript_utf16_fnv1a() {
        let value = item("x", "😀", "https://example.com/🦀", "正文");
        assert_eq!(content_fingerprint(&value), "2c08e101");
    }

    #[test]
    fn duplicate_guid_entries_keep_distinct_content_and_drop_all_exact_repeats() {
        let first = item("same", "A", "/a", "one");
        let second = item("same", "B", "/b", "two");
        let result = diff_items(
            &[],
            &HashMap::new(),
            vec![first.clone(), second.clone(), first, second.clone(), second],
            4,
        );
        assert!(result.changed);
        assert_eq!(result.update_cycle_id, 5);
        assert_eq!(result.stats.additions, 2);
        assert_eq!(result.item_guids.len(), 2);
        assert!(result.item_guids[1].starts_with("same#"));
    }

    #[test]
    fn unchanged_items_are_metadata_only() {
        let existing = item("id", "Title", "/post", "Body");
        let old = HashMap::from([("id".to_owned(), existing.clone())]);
        let result = diff_items(&["id".to_owned()], &old, vec![existing], 8);
        assert!(!result.changed);
        assert!(result.metadata_changed);
        assert_eq!(result.stats, Default::default());
    }

    #[test]
    fn changed_item_is_a_modification_not_an_addition() {
        let old_item = item("id", "Before", "/post", "Old");
        let new_item = item("id", "After", "/post", "New");
        let old = HashMap::from([("id".to_owned(), old_item)]);
        let result = diff_items(&["id".to_owned()], &old, vec![new_item], 0);
        assert!(result.changed);
        assert_eq!(result.stats.mods, 1);
        assert_eq!(result.stats.additions, 0);
        assert_eq!(result.items_by_guid["id"].modified, Some(true));
    }
}
