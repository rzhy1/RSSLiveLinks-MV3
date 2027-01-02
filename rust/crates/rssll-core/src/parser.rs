use crate::model::{FeedItem, FeedMetadata, ParsedFeed};
use serde_json::Value;
use std::fmt;
use url::Url;

const MAX_DESCRIPTION_LENGTH: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedParseError(pub String);

impl fmt::Display for FeedParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for FeedParseError {}

/// Detects JSON Feed or XML from a response body and parses it into normalized data.
/// Browser networking, DOM APIs and storage intentionally remain outside this function.
pub fn parse_feed(
    source: &str,
    feed_url: &str,
    existing_favicon_url: Option<&str>,
) -> Result<ParsedFeed, FeedParseError> {
    let cleaned = source.trim_start_matches('\u{feff}').trim();
    if cleaned.is_empty() {
        return Err(FeedParseError("Received empty response from server.".into()));
    }
    match cleaned.chars().next() {
        Some('{') => parse_json_feed(cleaned, feed_url),
        Some('<') => parse_xml_feed(cleaned, feed_url, existing_favicon_url),
        _ => Err(FeedParseError(format!(
            "Unrecognized feed format. Response starts with: {}",
            take_utf16(cleaned, 100)
        ))),
    }
}

fn parse_json_feed(source: &str, feed_url: &str) -> Result<ParsedFeed, FeedParseError> {
    let root: Value = serde_json::from_str(source)
        .map_err(|error| FeedParseError(format!("JSON Parsing Error: {error}")))?;
    // Google API 的错误（Key 无效、配额用尽、播放列表不存在）都在 error.message 里，
    // 直接把原因抛给界面，比"Unsupported JSON response"更容易定位问题。
    if let Some(error) = root.get("error") {
        let message = error.get("message").and_then(Value::as_str)
            .or_else(|| error.as_str())
            .unwrap_or("unknown API error");
        // reason 是原因（keyInvalid / quotaExceeded 等），location 指出具体哪个请求参数非法
        // （key / playlistId / maxResults），后者才是 "Invalid Value" 这类报错的排错关键。
        let first_error = error.get("errors").and_then(Value::as_array).and_then(|list| list.first());
        let reason = first_error.and_then(|first| first.get("reason")).and_then(Value::as_str);
        let location = first_error.and_then(|first| first.get("location")).and_then(Value::as_str);
        let detail = match (reason, location) {
            (Some(reason), Some(location)) => Some(format!("{reason}: {location}")),
            (Some(reason), None) => Some(reason.to_owned()),
            (None, Some(location)) => Some(location.to_owned()),
            (None, None) => None,
        };
        return Err(FeedParseError(match detail {
            Some(detail) => format!("API error: {message} ({detail})"),
            None => format!("API error: {message}"),
        }));
    }
    if is_youtube_playlist_response(&root) {
        return parse_youtube_playlist_items(&root, feed_url);
    }
    let is_json_feed = root.get("version").and_then(Value::as_str)
        .is_some_and(|version| version.starts_with("https://jsonfeed.org/version/"))
        || root.get("items").and_then(Value::as_array).is_some();
    if !is_json_feed {
        return Err(FeedParseError("Unsupported JSON response: expected JSON Feed or YouTube playlistItems API data.".into()));
    }
    let title = json_string(root.get("title")).filter(|value| !value.is_empty()).unwrap_or_else(|| "Unknown Feed".into());
    let home = json_string(root.get("home_page_url")).filter(|value| !value.is_empty())
        .unwrap_or_else(|| root_url_legacy(feed_url));
    let icon = json_string(root.get("icon")).filter(|value| !value.is_empty())
        .or_else(|| json_string(root.get("favicon")).filter(|value| !value.is_empty()))
        .map(|value| resolve_url(&value, feed_url)).filter(|value| !value.is_empty())
        .or_else(|| Some(format!("{}/favicon.ico", root_url_legacy(&home))));
    let items_value = root.get("items").and_then(Value::as_array);
    let mut items = Vec::new();
    if let Some(values) = items_value {
        for value in values {
            let title = json_string(value.get("title")).filter(|value| !value.is_empty()).unwrap_or_else(|| "Untitled".into());
            let url = json_string(value.get("url")).filter(|value| !value.is_empty())
                .or_else(|| json_string(value.get("external_url")).filter(|value| !value.is_empty()));
            let description = json_string(value.get("content_html")).filter(|value| !value.is_empty())
                .or_else(|| json_string(value.get("content_text")).filter(|value| !value.is_empty()))
                .or_else(|| json_string(value.get("summary")).filter(|value| !value.is_empty())).unwrap_or_default();
            let guid = json_string(value.get("id")).filter(|value| !value.is_empty())
                .or_else(|| url.clone()).unwrap_or_else(|| format!("gen:no-id|{title}"));
            items.push(FeedItem {
                guid, title: Some(trim11(&title)), url,
                description: truncate_description(&description),
                pub_date: json_string(value.get("date_published")),
                added: None, modified: None,
            });
        }
    }
    let pub_date = items.first().and_then(|item| item.pub_date.clone());
    Ok(ParsedFeed { metadata: FeedMetadata {
        feed_title: Some(title), more_stories: Some(home), favicon_url: icon, ttl: 0, pub_date,
    }, items })
}

fn is_youtube_playlist_response(root: &Value) -> bool {
    root.get("kind").and_then(Value::as_str) == Some("youtube#playlistItemListResponse")
        || root.get("items").and_then(Value::as_array).is_some_and(|items| items.iter().any(|item| {
            item.get("snippet").and_then(|snippet| snippet.get("resourceId"))
                .and_then(|resource| resource.get("videoId")).and_then(Value::as_str).is_some()
                || item.get("contentDetails").and_then(|details| details.get("videoId"))
                    .and_then(Value::as_str).is_some()
        }))
}

fn parse_youtube_playlist_items(root: &Value, feed_url: &str) -> Result<ParsedFeed, FeedParseError> {
    let values = root.get("items").and_then(Value::as_array)
        .ok_or_else(|| FeedParseError("Invalid YouTube playlistItems response: missing items array.".into()))?;
    let playlist_id = Url::parse(feed_url).ok().and_then(|url| {
        url.query_pairs().find(|(key, _)| key == "playlistId").map(|(_, value)| value.into_owned())
    });
    let mut playlist_url = Url::parse("https://www.youtube.com/playlist").expect("static YouTube URL is valid");
    if let Some(id) = playlist_id.as_deref() { playlist_url.query_pairs_mut().append_pair("list", id); }
    let mut items = Vec::with_capacity(values.len());
    let mut channel_title = None;
    for value in values {
        // part=contentDetails 的响应没有 snippet，不能直接跳过，否则整条订阅解析为空
        let snippet = value.get("snippet");
        let video_id = snippet
            .and_then(|snippet| snippet.get("resourceId"))
            .and_then(|resource| resource.get("videoId"))
            .and_then(Value::as_str)
            .or_else(|| value.get("contentDetails").and_then(|details| details.get("videoId")).and_then(Value::as_str));
        let Some(video_id) = video_id.filter(|id| !id.is_empty()) else { continue; };
        if channel_title.is_none() {
            channel_title = snippet.and_then(|snippet| json_string(snippet.get("channelTitle")))
                .filter(|title| !title.is_empty());
        }
        let title = snippet.and_then(|snippet| json_string(snippet.get("title")))
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| "Untitled YouTube video".into());
        let description = snippet.and_then(|snippet| json_string(snippet.get("description"))).unwrap_or_default();
        let pub_date = snippet.and_then(|snippet| json_string(snippet.get("publishedAt")))
            .or_else(|| json_string(value.get("contentDetails").and_then(|details| details.get("videoPublishedAt"))));
        items.push(FeedItem {
            guid: format!("youtube:video:{video_id}"),
            title: Some(trim11(&title)),
            url: Some(format!("https://www.youtube.com/watch?v={video_id}")),
            description: truncate_description(&description), pub_date, added: None, modified: None,
        });
    }
    let feed_title = channel_title.map(|title| format!("YouTube - {title}"))
        .unwrap_or_else(|| "YouTube playlist".to_owned());
    let pub_date = items.first().and_then(|item| item.pub_date.clone());
    Ok(ParsedFeed { metadata: FeedMetadata {
        feed_title: Some(feed_title), more_stories: Some(playlist_url.to_string()),
        favicon_url: Some("https://www.youtube.com/favicon.ico".to_owned()), ttl: 0, pub_date,
    }, items })
}

fn parse_xml_feed(
    source: &str,
    feed_url: &str,
    existing_favicon_url: Option<&str>,
) -> Result<ParsedFeed, FeedParseError> {
    if looks_like_html_error(source) {
        let title = capture_html_tag(source, "title")
            .or_else(|| capture_html_tag(source, "h1"))
            .unwrap_or_else(|| take_utf16(source, 200));
        return Err(FeedParseError(format!("Server returned HTML error page: {title}")));
    }
    let repaired = repair_bare_ampersands(source);
    let document = roxmltree::Document::parse(&repaired).map_err(|error| {
        FeedParseError(format!(
            "XML Parsing Error: {error}\nResponse preview: {}",
            take_utf16(source, 100)
        ))
    })?;
    let document_root = document.root_element();
    let feed_root = document
        .descendants()
        .find(|node| node.is_element() && node.tag_name().name().eq_ignore_ascii_case("channel"))
        .or_else(|| document.descendants().find(|node| {
            node.is_element() && node.tag_name().name().eq_ignore_ascii_case("feed")
        }))
        .unwrap_or(document_root);

    let date = direct_child(feed_root, &["lastbuilddate", "updated", "pubdate", "date"])
        .map(text_content)
        .filter(|value| !value.is_empty());
    let more_stories = best_link(feed_root)
        .map(|node| {
            node.attribute("href")
                .map(str::to_owned)
                .unwrap_or_else(|| text_content(node))
        })
        .filter(|value| !value.is_empty())
        .map(|value| resolve_url(&value, feed_url))
        .or_else(|| Some(root_url_legacy(feed_url)));

    let feed_title = direct_child(feed_root, &["title"]).map(|node| {
        let value = text_content(node);
        if value.is_empty() { "Unknown Feed".to_owned() } else { trim11(&value) }
    });

    let mut icon = feed_icon_url(feed_root, feed_url)
        .or_else(|| feed_icon_url(document_root, feed_url))
        .or_else(|| existing_favicon_url.map(str::to_owned));
    if icon.is_none() {
        if let Some(home) = more_stories.as_deref() {
            icon = Some(format!("{}/favicon.ico", root_url_legacy(home)));
        }
    }
    let ttl = direct_child(feed_root, &["ttl"])
        .and_then(|node| text_content(node).trim().parse::<u32>().ok())
        .unwrap_or(0);

    let mut items = Vec::new();
    for node in document.descendants().filter(|node| {
        node.is_element()
            && (node.tag_name().name().eq_ignore_ascii_case("item")
                || node.tag_name().name().eq_ignore_ascii_case("entry"))
    }) {
        let description = direct_child(node, &["description", "content", "summary", "encoded"])
            .map(text_content)
            .unwrap_or_default();
        let title = match direct_child(node, &["title"]).map(text_content) {
            Some(value) if !value.is_empty() => {
                let value = trim11(&value);
                if value.is_empty() { None } else { Some(value) }
            }
            _ => Some("Unknown title".to_owned()),
        };
        let url = best_link(node)
            .map(|link| {
                link.attribute("href")
                    .map(str::to_owned)
                    .unwrap_or_else(|| text_content(link))
            })
            .map(|value| trim11(&value))
            .filter(|value| !value.is_empty())
            .map(|value| resolve_url(&value, feed_url));
        let item_date = direct_child(
            node,
            &["pubdate", "updated", "date", "issued", "modified", "published"],
        )
        .map(text_content)
        .filter(|value| !value.is_empty())
        .or_else(|| date.clone());
        let guid = direct_child(node, &["guid", "id"])
            .map(text_content)
            .map(|value| trim11(&value))
            .filter(|value| !value.is_empty())
            .or_else(|| url.clone())
            .unwrap_or_else(|| format!("gen:title|{}", title.as_deref().unwrap_or("Unknown title")));
        items.push(FeedItem {
            guid,
            title,
            url,
            description: truncate_description(&description),
            pub_date: item_date,
            added: None,
            modified: None,
        });
    }

    Ok(ParsedFeed {
        metadata: FeedMetadata {
            feed_title,
            more_stories,
            favicon_url: icon,
            ttl,
            pub_date: date,
        },
        items,
    })
}

fn direct_child<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    names: &[&str],
) -> Option<roxmltree::Node<'a, 'input>> {
    for name in names {
        if let Some(found) = node.children().find(|child| {
            child.is_element() && child.tag_name().name().eq_ignore_ascii_case(name)
        }) {
            return Some(found);
        }
    }
    None
}

fn best_link<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
) -> Option<roxmltree::Node<'a, 'input>> {
    let links: Vec<_> = node.children().filter(|child| {
        child.is_element() && child.tag_name().name().eq_ignore_ascii_case("link")
    }).collect();
    links.iter().copied()
        .find(|link| link.attribute("rel") == Some("alternate")
            && link.attribute("type") == Some("text/html"))
        .or_else(|| links.iter().copied().find(|link| link.attribute("rel") == Some("alternate")))
        .or_else(|| links.iter().copied().find(|link| link.attribute("rel").is_none()))
        .or_else(|| links.first().copied())
}

fn feed_icon_url(node: roxmltree::Node<'_, '_>, feed_url: &str) -> Option<String> {
    if let Some(image) = direct_child(node, &["image"]) {
        let from_url = direct_child(image, &["url"]).map(text_content).unwrap_or_default();
        let from_attr = image.attributes().find(|attr| {
            attr.name() == "resource" || attr.name() == "href"
        }).map(|attr| attr.value().to_owned()).unwrap_or_default();
        let value = if from_url.trim().is_empty() { from_attr } else { from_url };
        if !value.trim().is_empty() {
            return Some(resolve_url(value.trim(), feed_url));
        }
    }
    direct_child(node, &["logo", "icon"]).and_then(|icon| {
        let value = text_content(icon);
        let value = if value.trim().is_empty() {
            icon.attribute("href").unwrap_or("").to_owned()
        } else {
            value
        };
        if value.trim().is_empty() { None } else { Some(resolve_url(value.trim(), feed_url)) }
    })
}

fn text_content(node: roxmltree::Node<'_, '_>) -> String {
    node.descendants()
        .filter(|child| child.is_text())
        .filter_map(|child| child.text())
        .collect()
}

fn json_string(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_owned)
}

fn trim11(value: &str) -> String {
    value.trim().to_owned()
}

fn truncate_description(value: &str) -> String {
    take_utf16(value, MAX_DESCRIPTION_LENGTH)
}

fn take_utf16(value: &str, max_units: usize) -> String {
    let mut output = String::new();
    let mut used = 0;
    for character in value.chars() {
        let units = character.len_utf16();
        if used + units > max_units { break; }
        output.push(character);
        used += units;
    }
    output
}

fn resolve_url(value: &str, base: &str) -> String {
    if value.is_empty() { return String::new(); }
    Url::parse(base)
        .ok()
        .and_then(|url| url.join(value).ok())
        .map(|url| url.to_string())
        .unwrap_or_else(|| value.to_owned())
}

fn root_url_legacy(value: &str) -> String {
    let start = value.find('.').unwrap_or(usize::MAX);
    let slash = if start == usize::MAX { None } else { value[start..].find('/').map(|i| start + i) };
    match slash {
        Some(index) if index > 0 => value[..index].to_owned(),
        _ => value.to_owned(),
    }
}

fn repair_bare_ampersands(source: &str) -> String {
    let mut output = String::with_capacity(source.len());
    let mut index = 0;
    while index < source.len() {
        let rest = &source[index..];
        if rest.starts_with("<![CDATA[") {
            if let Some(end) = rest.find("]]>") {
                let end_index = index + end + 3;
                output.push_str(&source[index..end_index]);
                index = end_index;
                continue;
            }
        }
        let character = rest.chars().next().expect("index is within string");
        if character == '&' && !is_entity_reference(&rest[1..]) {
            output.push_str("&amp;");
        } else {
            output.push(character);
        }
        index += character.len_utf8();
    }
    output
}

fn is_entity_reference(value: &str) -> bool {
    let Some(end) = value.find(';') else { return false; };
    let entity = &value[..end];
    matches!(entity, "lt" | "gt" | "amp" | "apos" | "quot")
        || entity.strip_prefix("#x").or_else(|| entity.strip_prefix("#X"))
            .is_some_and(|digits| !digits.is_empty() && digits.chars().all(|c| c.is_ascii_hexdigit()))
        || entity.strip_prefix('#')
            .is_some_and(|digits| !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()))
}

fn looks_like_html_error(source: &str) -> bool {
    let lower = source.trim_start().to_ascii_lowercase();
    lower.starts_with("<!doctype html") || lower.starts_with("<html ") || lower.starts_with("<html>")
}

fn capture_html_tag(source: &str, tag: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    let open = format!("<{tag}");
    let start = lower.find(&open)?;
    let content_start = lower[start..].find('>')? + start + 1;
    let close = format!("</{tag}>");
    let end = lower[content_start..].find(&close)? + content_start;
    let value = source[content_start..end].trim();
    if value.is_empty() { None } else { Some(value.to_owned()) }
}

#[cfg(test)]
mod tests {
    use super::parse_feed;

    #[test]
    fn xml_empty_and_missing_titles_keep_legacy_fallbacks() {
        let source = "<rss><channel><title></title><item><guid>empty</guid><title></title></item><item><guid>space</guid><title> </title></item><item><guid>missing</guid></item></channel></rss>";
        let parsed = parse_feed(source, "https://example.com/feed.xml", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("Unknown Feed"));
        assert_eq!(parsed.items[0].title.as_deref(), Some("Unknown title"));
        assert_eq!(parsed.items[1].title, None);
        assert_eq!(parsed.items[2].title.as_deref(), Some("Unknown title"));
    }

    #[test]
    fn parses_rss20_with_cdata_relative_links_and_dates() {
        let source = include_str!("../../../../tests/fixtures/rss20.xml");
        let parsed = parse_feed(source, "https://example.com/feed.xml", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("RSS 2.0 fixture"));
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].guid, "rss-item-1");
        assert_eq!(parsed.items[0].url.as_deref(), Some("https://example.com/posts/one"));
        assert!(parsed.items[0].description.contains("& and <markup>"));
    }

    #[test]
    fn parses_rss10_rdf_items_and_root_level_image() {
        let source = include_str!("../../../../tests/fixtures/rss10.rdf");
        let parsed = parse_feed(source, "https://example.com/rss10.rdf", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("RSS 1.0 fixture"));
        assert_eq!(parsed.metadata.favicon_url.as_deref(), Some("https://example.com/icon.png"));
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].guid, "https://example.com/posts/rdf");
        assert_eq!(parsed.items[0].title.as_deref(), Some("RDF item"));
    }

    #[test]
    fn parses_atom10_namespaces_and_alternate_links() {
        let source = include_str!("../../../../tests/fixtures/atom10.xml");
        let parsed = parse_feed(source, "https://example.com/atom.xml", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("Atom 1.0 fixture"));
        assert_eq!(parsed.metadata.more_stories.as_deref(), Some("https://example.com/"));
        assert_eq!(parsed.items[0].url.as_deref(), Some("https://example.com/posts/atom"));
    }

    #[test]
    fn parses_json_feed() {
        let source = include_str!("../../../../tests/fixtures/jsonfeed.json");
        let parsed = parse_feed(source, "https://example.com/feed.json", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("JSON Feed fixture"));
        assert_eq!(parsed.items[0].guid, "json-item-1");
        assert_eq!(parsed.items[0].description, "JSON Feed body");
    }

    #[test]
    fn json_feed_empty_fields_follow_existing_javascript_fallbacks() {
        let source = r#"{
            "title": "",
            "home_page_url": "",
            "icon": "",
            "favicon": "https://example.com/icon.png",
            "items": [{
                "id": "",
                "title": "",
                "url": "",
                "external_url": "https://example.com/external",
                "content_html": "",
                "content_text": "fallback body"
            }]
        }"#;
        let parsed = parse_feed(source, "https://example.com/feed.json", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("Unknown Feed"));
        assert_eq!(parsed.metadata.favicon_url.as_deref(), Some("https://example.com/icon.png"));
        assert_eq!(parsed.items[0].title.as_deref(), Some("Untitled"));
        assert_eq!(parsed.items[0].url.as_deref(), Some("https://example.com/external"));
        assert_eq!(parsed.items[0].guid, "https://example.com/external");
        assert_eq!(parsed.items[0].description, "fallback body");
    }

    #[test]
    fn parses_youtube_data_api_playlist_items() {
        let source = r#"{"kind":"youtube#playlistItemListResponse","items":[{"snippet":{"title":"Example video","description":"Video description","publishedAt":"2026-12-31T12:00:00Z","channelTitle":"Example channel","resourceId":{"kind":"youtube#video","videoId":"abc123"}}}]}"#;
        let parsed = parse_feed(source, "https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=UU123&maxResults=5&key=secret", None).unwrap();
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("YouTube - Example channel"));
        assert_eq!(parsed.metadata.more_stories.as_deref(), Some("https://www.youtube.com/playlist?list=UU123"));
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].guid, "youtube:video:abc123");
        assert_eq!(parsed.items[0].url.as_deref(), Some("https://www.youtube.com/watch?v=abc123"));
        assert_eq!(parsed.items[0].title.as_deref(), Some("Example video"));
        assert_eq!(parsed.items[0].description, "Video description");
        assert_eq!(parsed.items[0].pub_date.as_deref(), Some("2026-12-31T12:00:00Z"));
    }

    #[test]
    fn parses_content_details_only_playlist_items() {
        let source = r#"{"kind":"youtube#playlistItemListResponse","items":[{"contentDetails":{"videoId":"cd001","videoPublishedAt":"2026-12-30T08:00:00Z"}},{"snippet":{"title":"no id"}},{"contentDetails":{"videoId":""},"snippet":{"title":"From snippet","resourceId":{"videoId":"snip002"}}}]}"#;
        let parsed = parse_feed(source,
            "https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=UU999&key=redacted", None).unwrap();
        // 没有 videoId 的条目必须丢弃，不能生成空链接
        assert_eq!(parsed.items.len(), 2);
        assert_eq!(parsed.items[0].guid, "youtube:video:cd001");
        assert_eq!(parsed.items[0].url.as_deref(), Some("https://www.youtube.com/watch?v=cd001"));
        assert_eq!(parsed.items[0].title.as_deref(), Some("Untitled YouTube video"));
        assert!(parsed.items[0].description.is_empty());
        assert_eq!(parsed.items[0].pub_date.as_deref(), Some("2026-12-30T08:00:00Z"));
        assert_eq!(parsed.items[1].guid, "youtube:video:snip002");
        assert_eq!(parsed.items[1].title.as_deref(), Some("From snippet"));
        assert_eq!(parsed.metadata.feed_title.as_deref(), Some("YouTube playlist"));
        assert_eq!(parsed.metadata.more_stories.as_deref(), Some("https://www.youtube.com/playlist?list=UU999"));
    }

    #[test]
    fn recognizes_empty_youtube_playlist_response() {
        let parsed = parse_feed(r#"{"kind":"youtube#playlistItemListResponse","items":[]}"#,
            "https://www.googleapis.com/youtube/v3/playlistItems?playlistId=UU123", None).unwrap();
        assert!(parsed.items.is_empty());
        assert_eq!(parsed.metadata.more_stories.as_deref(), Some("https://www.youtube.com/playlist?list=UU123"));
    }

    #[test]
    fn surfaces_google_api_error_reason_and_location() {
        let source = r#"{"error":{"code":400,"message":"Invalid Value","errors":[{"message":"Invalid Value","reason":"badRequest","location":"key","locationType":"parameter"}]}}"#;
        let error = parse_feed(source, "https://www.googleapis.com/youtube/v3/playlistItems?playlistId=UU123", None).unwrap_err();
        assert_eq!(error.0, "API error: Invalid Value (badRequest: key)");
    }

    #[test]
    fn rejects_malformed_xml_and_empty_responses() {
        let invalid = include_str!("../../../../tests/fixtures/invalid.xml");
        assert!(parse_feed(invalid, "https://example.com/feed.xml", None).is_err());
        assert!(parse_feed("  ", "https://example.com/feed.xml", None).is_err());
    }

    #[test]
    fn repairs_bare_ampersands_without_touching_cdata() {
        let source = "<rss><channel><item><description>Fish & chips</description><guid>x</guid></item></channel></rss>";
        let parsed = parse_feed(source, "https://example.com/feed.xml", None).unwrap();
        assert_eq!(parsed.items[0].description, "Fish & chips");
    }
}
