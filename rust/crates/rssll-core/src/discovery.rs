use url::Url;

/// Mirrors background.js normalizeUrl: force HTTPS, lowercase host, strip a
/// non-root trailing slash, retain query, and discard fragments and ports.
pub fn normalize_url(value: &str) -> String {
    if let Ok(url) = Url::parse(value) {
        let host = url.host_str().unwrap_or("").to_lowercase();
        let mut path = url.path().to_owned();
        if path.len() > 1 && path.ends_with('/') {
            path.pop();
        }
        let query = url.query().map(|value| format!("?{value}")).unwrap_or_default();
        return format!("https://{host}{path}{query}");
    }
    value.to_lowercase().trim_end_matches('/').to_owned()
}

/// Mirrors the current lightweight content-format classifier.
pub fn detect_content_format(content: &str) -> &'static str {
    if content.trim().is_empty() {
        return "empty";
    }
    let normalized = content.trim().to_lowercase();
    if has_tag_prefix(&normalized, "<rss")
        || (normalized.contains("<channel") && normalized.contains("<item"))
    {
        return "rss";
    }
    if [
        "<sitemapindex", "<urlset", "<sitemap>", "<url>", "<loc>", "<lastmod>",
    ].iter().any(|needle| normalized.contains(needle)) {
        return "sitemap";
    }
    if normalized.starts_with('{') || normalized.starts_with('[') {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(content) {
            let items = value.get("items").and_then(serde_json::Value::as_array);
            let is_youtube_api = value.get("kind").and_then(serde_json::Value::as_str)
                == Some("youtube#playlistItemListResponse")
                || items.is_some_and(|items| items.iter().any(|item| {
                    item.get("snippet").and_then(|snippet| snippet.get("resourceId"))
                        .and_then(|resource| resource.get("videoId")).and_then(serde_json::Value::as_str).is_some()
                        || item.get("contentDetails").and_then(|details| details.get("videoId"))
                            .and_then(serde_json::Value::as_str).is_some()
                }));
            if is_youtube_api { return "youtube-api"; }
            let is_json_feed = value.get("version").and_then(serde_json::Value::as_str)
                .is_some_and(|version| version.starts_with("https://jsonfeed.org/version/"))
                || items.is_some();
            if is_json_feed { return "json-feed"; }
        }
    }
    if normalized.contains("<rss")
        || (normalized.contains("<channel") && normalized.contains("<item"))
    {
        return "rss";
    }
    if normalized.contains("<feed") || normalized.contains("<entry") {
        if normalized.contains("http://www.w3.org/2005/atom")
            || (normalized.contains("<id>") && normalized.contains("<updated>"))
        {
            return "atom";
        }
    }
    "unknown"
}

pub fn is_likely_feed_content(content: &str) -> bool {
    if content.trim().is_empty() {
        return false;
    }
    let normalized = content.trim().to_lowercase();
    if normalized.starts_with("<!doctype html") || normalized.starts_with("<html") {
        return false;
    }
    const TOKENS: [&str; 17] = [
        "<rss", "<channel", "<item", "<feed", "<entry", "<pubdate", "<updated",
        "<published", "<summary", "<guid", "<id>", "<lastbuilddate", "<generator",
        "<language", "<category", "<enclosure", "<source",
    ];
    TOKENS.iter().filter(|token| normalized.contains(**token)).count() >= 2
}

fn has_tag_prefix(value: &str, prefix: &str) -> bool {
    value.find(prefix).is_some_and(|index| {
        value[prefix.len() + index..]
            .chars()
            .next()
            .is_some_and(|next| next.is_whitespace() || next == '>')
    })
}

#[cfg(test)]
mod tests {
    use super::{detect_content_format, is_likely_feed_content, normalize_url};

    #[test]
    fn classifies_rss_atom_json_sitemap_and_unknown_content() {
        assert_eq!(detect_content_format("<rss version='2.0'><channel/></rss>"), "rss");
        assert_eq!(detect_content_format("<feed xmlns='http://www.w3.org/2005/Atom'><entry/></feed>"), "atom");
        assert_eq!(detect_content_format(r#"{"version":"https://jsonfeed.org/version/1.1","items":[]}"#), "json-feed");
        assert_eq!(detect_content_format(r#"{"kind":"youtube#playlistItemListResponse","items":[]}"#), "youtube-api");
        assert_eq!(detect_content_format("<urlset><url><loc>https://example.com</loc></url></urlset>"), "sitemap");
        assert_eq!(detect_content_format("<html><body>hello</body></html>"), "unknown");
        assert_eq!(detect_content_format("  "), "empty");
    }

    #[test]
    fn loose_feed_validation_excludes_html_and_requires_two_feed_markers() {
        assert!(is_likely_feed_content("<rss><channel><item/></channel></rss>"));
        assert!(!is_likely_feed_content("<html><body><item>news</item></body></html>"));
        assert!(!is_likely_feed_content("<title>Only title</title>"));
    }

    #[test]
    fn url_normalization_matches_existing_https_comparison_key() {
        assert_eq!(normalize_url("http://Example.COM/path/?q=1#fragment"), "https://example.com/path?q=1");
        assert_eq!(normalize_url("https://EXAMPLE.com/"), "https://example.com/");
        assert_eq!(normalize_url("not a url///"), "not a url");
    }
}
