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
    let title = json_string(root.get("title")).filter(|value| !value.is_empty()).unwrap_or_else(|| "Unknown Feed".into());
    let home = json_string(root.get("home_page_url")).filter(|value| !value.is_empty())
        .unwrap_or_else(|| root_url_legacy(feed_url));
    let icon = json_string(root.get("icon")).filter(|value| !value.is_empty())
        .or_else(|| json_string(root.get("favicon")).filter(|value| !value.is_empty()))
        .map(|value| resolve_url(&value, feed_url))
        .filter(|value| !value.is_empty())
        .or_else(|| Some(format!("{}/favicon.ico", root_url_legacy(&home))));
    let items_value = root.get("items").and_then(Value::as_array);
    let mut items = Vec::new();
    if let Some(values) = items_value {
        for value in values {
            let title = json_string(value.get("title")).filter(|value| !value.is_empty()).unwrap_or_else(|| "Untitled".into());
            let title = trim11(&title);
            let url = json_string(value.get("url")).filter(|value| !value.is_empty())
                .or_else(|| json_string(value.get("external_url")).filter(|value| !value.is_empty()));
            let description = json_string(value.get("content_html")).filter(|value| !value.is_empty())
                .or_else(|| json_string(value.get("content_text")).filter(|value| !value.is_empty()))
                .or_else(|| json_string(value.get("summary")).filter(|value| !value.is_empty()))
                .unwrap_or_default();
            let guid = json_string(value.get("id"))
                .filter(|value| !value.is_empty())
                .or_else(|| url.clone())
                .unwrap_or_else(|| format!("gen:no-id|{title}"));
            items.push(FeedItem {
                guid,
                title: Some(title.clone()),
                url,
                description: truncate_description(&description),
                pub_date: json_string(value.get("date_published")),
                added: None,
                modified: None,
            });
        }
    }
    let pub_date = items.first().and_then(|item| item.pub_date.clone());
    Ok(ParsedFeed {
        metadata: FeedMetadata {
            feed_title: Some(title),
            more_stories: Some(home),
            favicon_url: icon,
            ttl: 0,
            pub_date,
        },
        items,
    })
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
        .and_then(|node| parse_js_parse_int(&text_content(node)))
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
            Some(value) if value.is_empty() => Some("Unknown title".to_owned()),
            Some(value) => { let value = trim11(&value); if value.is_empty() { None } else { Some(value) } }
            None => Some("Unknown title".to_owned()),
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
            .unwrap_or_else(|| format!("gen:title|{}", title.as_deref().unwrap_or("undefined")));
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

fn parse_js_parse_int(value: &str) -> Option<u32> {
    let value = value.trim_start();
    let bytes = value.as_bytes();
    let mut end = usize::from(bytes.first().is_some_and(|b| *b == b'+' || *b == b'-'));
    let start = end;
    while bytes.get(end).is_some_and(u8::is_ascii_digit) { end += 1; }
    if end == start { return None; }
    let parsed = value[..end].parse::<i64>().ok()?;
    Some(parsed.clamp(0, i64::from(u32::MAX)) as u32)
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
    fn parser_preserves_legacy_blank_title_guids_and_ttl() {
        let xml = "<rss><channel><ttl>60.0</ttl><item><title> </title></item></channel></rss>";
        let parsed = parse_feed(xml, "https://example.com/feed.xml", None).unwrap();
        assert_eq!(parsed.metadata.ttl, 60);
        assert_eq!(parsed.items[0].title, None);
        assert_eq!(parsed.items[0].guid, "gen:title|undefined");
        let missing = parse_feed("<rss><channel><item></item></channel></rss>", "https://example.com/feed.xml", None).unwrap();
        assert_eq!(missing.items[0].guid, "gen:title|Unknown title");
        let json = parse_feed(r#"{"items":[{"title":" ","id":"","url":""}]}"#, "https://example.com/feed.json", None).unwrap();
        assert_eq!(json.items[0].title.as_deref(), Some(""));
        assert_eq!(json.items[0].guid, "gen:no-id|");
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
