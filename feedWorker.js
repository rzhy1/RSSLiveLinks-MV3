/**
 * RSS Live Links - Final, robust worker with dual XML/JSON support.
 * This version fixes a critical XML parsing bug and simplifies the diffing
 * algorithm for maximum stability.
 */
// ===================================================================
// ==================== 1. 辅助函数 ==================================
// ===================================================================

/*
 * 条目正文只保留前 4096 个字符。
 * 弹窗 tooltip 最多展示 200 字，但 RSS 的 content:encoded 常常是整篇文章（几十 KB）。
 * 全文驻留在常驻的 offscreen 文档里会长期占用大量内存，刷新时还会产生大量临时字符串。
 */
var MAX_DESCRIPTION_LENGTH = 4096;

function truncateDescription(desc) {
	if (typeof desc !== 'string') return '';
	return desc.length > MAX_DESCRIPTION_LENGTH ? desc.substring(0, MAX_DESCRIPTION_LENGTH) : desc;
}

function localRunRequest(request, data, feed) {
	data.testing = {feed: feed}
	runUpdate(1, data);
}

// ===================================================================
// ==================== 2. 核心请求与解析逻辑 =======================
// ===================================================================

function runUpdate(id, data) {
	// 自愈：管理器未初始化时按需创建（初始化失败或切换策略期间兜底）
	if (!xmlHttpRequestManager) {
		xmlHttpRequestManager = new XMLHttpRequestManager();
	}
	data.response = {};
	data.id = id;
	// 请求与解析必须用同一个清洗过的地址：否则请求成功、但解析器从脏地址里取不到 playlistId，
	// 订阅主页链接会退化成 https://www.youtube.com/。
	if (typeof sanitizeFeedUrl === 'function') {
		data.url = sanitizeFeedUrl(data.url);
	}
	var feed = data.feed;
	data.response.feed = {
		updateCycleId: feed.updateCycleId,
		baseURL: feed.baseURL,
		parentURL: feed.parentURL,
		itemGuids: feed.itemGuids,
		itemsByGuid: feed.itemsByGuid,
		deletedItems: feed.deletedItems,
		moreStories: feed.moreStories,
		txtHash: feed.txtHash,
		ttl: feed.ttl,
		pubDate: feed.pubDate,
		stats: feed.stats,
		faviconURL: feed.faviconURL
	};
	xmlHttpRequestManager.runRequest(data.url, data, handleResponse, handleError, data.timeout, !!data.preferProxy, data.priority || 0);
};

function endUpdate (data, changed) {
	var response = data.response;
	response.changed = changed;
	// 回传本次请求是否经代理，供主线程维护按订阅的代理偏好
	response.usedProxy = !!data.usedProxy;
	response.retryAfterMs = data.retryAfterMs || 0;
	response.requestGeneration = data.requestGeneration;
	if (data.testing) {
		var feed = data.testing.feed;
		feed.handleUpdate(response);
	} else {
		if(typeof returnResponse === 'function') {
			returnResponse(data.id, response);
		}
	}
}


function handleResponse(data, doc, txt) {
    var ready = (typeof window !== 'undefined' && window.RSSLLRustReady)
        ? window.RSSLLRustReady
        : Promise.resolve(null);
    Promise.resolve(ready).then(function (rust) {
        if (rust && typeof rust.parse_feed_json === 'function') {
            handleResponseWithRust(data, txt, rust);
        } else {
            handleResponseLegacy(data, doc, txt);
        }
    }).catch(function (error) {
        data.response.error = "Feed processing error: " + error.message;
        endUpdate(data, false);
    });
}

function handleResponseWithRust(data, txt, rust) {
    try {
        if (!txt || txt.trim() === '') throw new Error("Received empty response from server.");
        var cleaned = (txt.charCodeAt(0) === 0xFEFF ? txt.substring(1) : txt).trim();
        // Hash before parsing: unchanged feeds should not pay the full XML/JSON
        // parsing and object-allocation cost on every refresh. Do not commit the
        // new hash until parsing succeeds, so the legacy fallback can still run.
        var rustHash = typeof rust.source_hash === 'function'
            ? rust.source_hash(cleaned)
            : null;
        if (rustHash && data.feed && data.feed.txtHash === rustHash) {
            endUpdate(data, false);
            return;
        }

        var parsedJson = null;
        try {
            parsedJson = rust.parse_feed_json(
                cleaned,
                data.url,
                (data.feed && data.feed.faviconURL) || null
            );
        } catch (rustParseError) {
            // A valid feed that the Rust parser does not yet understand must
            // still be handled by the established browser DOMParser/JSON path.
            // Keep the fallback before hasContentChanged mutates the response hash.
            console.warn('[RSS Live Links] Rust parser rejected this response; retrying with the legacy parser.', rustParseError);
            handleResponseLegacy(data, null, txt);
            return;
        }
        var parsed;
        try {
            parsed = JSON.parse(parsedJson);
        } finally {
            // 解析成对象后立刻丢掉 JSON 字符串（大订阅时是几 MB 的完整副本）
            parsedJson = null;
        }
        // Retry recognized-but-empty parses before changing the source hash or
        // treating all previously stored items as deleted.
        if ((!Array.isArray(parsed.items) || parsed.items.length === 0)
            && typeof rust.detect_content_format_wasm === 'function'
            && rust.detect_content_format_wasm(cleaned) !== 'unknown') {
            console.warn('[RSS Live Links] Rust parser returned no items for a recognized feed; retrying with the legacy parser.');
            handleResponseLegacy(data, null, txt);
            return;
        }
        // 走到这里不再需要原始响应和清洗副本：wasm 结果已经是独立对象。
        // wasm 线性内存只增不减，JS 侧尽早放掉这几 MB 原文能直接压低解析峰值。
        var fallbackHash = rustHash;
        if (!fallbackHash && typeof sha256Sync === 'function') {
            fallbackHash = sha256Sync(cleaned);
        }
        if (fallbackHash) {
            txt = null;
            cleaned = null;
        }
        // Keep the hash update after successful Rust parsing. If parsing is
        // rejected above, handleResponseLegacy() must still see the old hash.
        if (rustHash) {
            data.response.feed.txtHash = rustHash;
        } else if (!hasContentChanged(data, fallbackHash ? null : cleaned, fallbackHash)) {
            endUpdate(data, false);
            return;
        }

        var responseFeed = data.response.feed;
        var metadata = parsed.metadata || {};
        if (metadata.feedTitle) responseFeed.feedTitle = trim11(metadata.feedTitle);
        responseFeed.moreStories = metadata.moreStories || getRootURL(data.url);
        if (metadata.faviconUrl) responseFeed.faviconURL = metadata.faviconUrl;
        responseFeed.ttl = Number(metadata.ttl) || 0;
        responseFeed.pubDate = metadata.pubDate ? createDate(metadata.pubDate) : new Date();

        var newItems = (parsed.items || []).map(function (item) {
            item.pubDate = item.pubDate
                ? createDate(item.pubDate)
                : (responseFeed.pubDate || new Date());
            return item;
        });
        var changed = processItems(data, newItems);
        endUpdate(data, changed);
    } catch (error) {
        var stack = error.stack ? error.stack.split(String.fromCharCode(10)).slice(0, 5).join(String.fromCharCode(10)) : 'No stack trace';
        data.response.error = 'Feed processing error: ' + error.message + String.fromCharCode(10) + stack;
        endUpdate(data, false);
    }
}

function handleResponseLegacy(data, doc, txt) {
	try {
        if (!txt || txt.trim() === '') throw new Error("Received empty response from server.");

        // 防御：剥离 BOM 和前置空白，避免编码污染导致格式误判
        const cleaned = txt.replace(/^\uFEFF/, '').trim();
        const firstChar = cleaned.charAt(0);

        if (firstChar === '<') {
			// 防御：如果内容其实是 HTML 错误页，直接提取可读错误信息
			if (/^\s*<\s*!doctype\s+html/i.test(cleaned) || /^\s*<\s*html[\s>]/i.test(cleaned)) {
				const titleMatch = cleaned.match(/<title[^>]*>([^<]+)<\/title>/i);
				const h1Match = cleaned.match(/<h1[^>]*>([^<]+)<\/h1>/i);
				const snippet = cleaned.substring(0, 200);
				const errDesc = titleMatch ? titleMatch[1] : (h1Match ? h1Match[1] : snippet);
				throw new Error("Server returned HTML error page: " + errDesc);
			}

			// 只转义 CDATA 之外的裸 &，避免破坏 <![CDATA[...]]> 内的 URL 参数与原文
			const cleanedTxt = cleaned.replace(
				/<!\[CDATA\[[\s\S]*?\]\]>|&(?!lt;|gt;|amp;|apos;|quot;|#\d+;|#x[\da-f]+;)/gi,
				m => (m.charCodeAt(0) === 60 ? m : '&amp;')
			);
			const parser = new DOMParser();
			doc = parser.parseFromString(cleanedTxt, "application/xml");
			const parserError = doc.getElementsByTagName("parsererror");
			if (parserError.length > 0) {
				// 防御：XML 解析失败时，附带原始响应前 100 字符，方便定位服务器到底返回了什么
				const preview = cleaned.substring(0, 100);
				throw new Error("XML Parsing Error: " + parserError[0].textContent.trim() + "\nResponse preview: " + preview);
			}
            endUpdate(data, populateFromXML(data, doc, cleaned, null));

        } else if (firstChar === '{') {
            const jsonData = JSON.parse(cleaned);
            endUpdate(data, populateFromJSON(data, jsonData, cleaned, null));
        } else {
			// 防御：无法识别格式时，显示前 100 字符帮助判断
			const preview = cleaned.substring(0, 100);
            throw new Error("Unrecognized feed format. Response starts with: " + preview);
        }
	} catch (e) {
		var stack = e.stack ? e.stack.split('\n').slice(0, 5).join('\n') : 'No stack trace';
		data.response.error = `Feed processing error: ${e.message}\n${stack}`;
		endUpdate(data, false);
	}
}

function handleError(data, errorText) {
	data.response.error = errorText;
	endUpdate(data, false);
}

// ===================================================================
// ==================== 3. 数据填充与转换 ==========================
// ===================================================================

function hasContentChanged(data, txt, txtHash) {
    // Use the Rust implementation when the WASM module is ready; preserve the
    // original JavaScript hash as a no-build / unsupported-browser fallback.
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    var newHash = txtHash || (rust && rust.source_hash ? rust.source_hash(txt) : sha256Sync(txt));
    if (data.feed.txtHash === newHash) return false;
    data.response.feed.txtHash = newHash;
    return true;
}

// 按 localName 优先级查找直接子元素（兼容 content:encoded / dc:date 等带命名空间前缀的标签）
function findDirectChildByLocalName(parent, localNames) {
	if (!parent || !parent.children) return null;
	const children = parent.children;
	for (let p = 0; p < localNames.length; p++) {
		const target = localNames[p];
		for (let i = 0; i < children.length; i++) {
			const ln = (children[i].localName || children[i].nodeName || '').toLowerCase();
			if (ln === target) return children[i];
		}
	}
	return null;
}

// 按优先级选取最佳 <link> 元素（优先 alternate + text/html，其次 alternate，其次无 rel 属性，最后兜底任意 link）
function findBestLinkNode(parent) {	if (!parent || !parent.children) return null;
	const links = [];
	const children = parent.children;
	for (let i = 0; i < children.length; i++) {
		const ln = (children[i].localName || children[i].nodeName || '').toLowerCase();
		if (ln === 'link') links.push(children[i]);
	}
	if (links.length === 0) return null;
	return links.find(l => l.getAttribute('rel') === 'alternate' && l.getAttribute('type') === 'text/html')
		|| links.find(l => l.getAttribute('rel') === 'alternate')
		|| links.find(l => !l.getAttribute('rel'))
		|| links[0];
}

// 从订阅 XML 中提取站点图标：RSS 2.0 <image><url>、RSS 1.0 <image rdf:resource>、
// Atom <logo>/<icon>。相对地址按订阅地址解析。
function getFeedIconURL(feedRoot, feedUrl) {
	var imageNode = findDirectChildByLocalName(feedRoot, ['image']);
	if (imageNode) {
		var urlNode = findDirectChildByLocalName(imageNode, ['url']);
		var iconUrl = urlNode ? (urlNode.textContent || '').trim() : '';
		if (!iconUrl) iconUrl = imageNode.getAttribute('rdf:resource') || imageNode.getAttribute('href') || '';
		if (iconUrl) return resolveFeedUrl(iconUrl.trim(), feedUrl);
	}
	var logoNode = findDirectChildByLocalName(feedRoot, ['logo', 'icon']);
	if (logoNode) {
		var v = (logoNode.textContent || '').trim() || logoNode.getAttribute('href') || '';
		if (v) return resolveFeedUrl(v, feedUrl);
	}
	return '';
}

function resolveFeedUrl(u, base) {
	if (!u) return '';
	try { return new URL(u, base).href; } catch (e) { return u; }
}

function populateFromXML (data, doc, txt, txtHash) {
	if (!hasContentChanged(data, txt, txtHash)) return false;
	var responseFeed = data.response.feed;
	var feedRoot = doc.querySelector("channel") || doc.querySelector("feed") || doc.documentElement;
	var dateNode = findDirectChildByLocalName(feedRoot, ['lastbuilddate', 'updated', 'pubdate', 'date']);
	var dateString = dateNode ? dateNode.textContent : '';
	responseFeed.pubDate = dateString ? createDate(dateString) : new Date();
	var linkNode = findBestLinkNode(feedRoot);
	responseFeed.moreStories = (linkNode ? (linkNode.getAttribute('href') || getInner(linkNode, null)) : null) || getRootURL(data.url);
	var titleNode = findDirectChildByLocalName(feedRoot, ['title']);
	if (titleNode) responseFeed.feedTitle = trim11(getInner(titleNode, "Unknown Feed"));
	// 图标优先级：订阅自带图标 -> 已有的图标 -> 站点根目录 favicon.ico（后续会由后台从 HTML/Manifest 校正）
	// RSS 1.0 的 <image> 与 <channel> 同级，需要在文档根节点再找一次
	var myFavIconURL = getFeedIconURL(feedRoot, data.url) ||
		getFeedIconURL(doc.documentElement, data.url) ||
		data.feed.faviconURL;
	if (!myFavIconURL && responseFeed.moreStories) myFavIconURL = getRootURL(responseFeed.moreStories) + "/favicon.ico";
	if (myFavIconURL) responseFeed.faviconURL = myFavIconURL;
	var ttlNode = findDirectChildByLocalName(feedRoot, ['ttl']);
	var ttlContent = ttlNode ? ttlNode.textContent : "0";
	responseFeed.ttl = parseInt(ttlContent, 10) || 0;
	var items = doc.querySelectorAll('item, entry');
	var newItems = Array.from(items).map(itemXML => getFeedItemFromXML(itemXML, data));
	var changed = processItems(data, newItems);
	return changed;
}

function isYouTubeDataApiResponse(jsonData) {
    if (!jsonData || typeof jsonData !== 'object') return false;
    if (jsonData.kind === 'youtube#playlistItemListResponse') return true;
    return Array.isArray(jsonData.items) && jsonData.items.some(function (item) {
        return !!(item && (
            (item.snippet && item.snippet.resourceId && item.snippet.resourceId.videoId) ||
            (item.contentDetails && item.contentDetails.videoId)
        ));
    });
}

function populateFromYouTubeDataAPI(data, jsonData) {
    var responseFeed = data.response.feed;
    var playlistId = '';
    try {
        playlistId = new URL(data.url).searchParams.get('playlistId') || '';
    } catch (e) { /* malformed URL: retain a generic YouTube playlist link */ }
    responseFeed.feedTitle = 'YouTube playlist';
    var newItems = (jsonData.items || []).map(function (itemJSON) {
        var snippet = itemJSON && itemJSON.snippet ? itemJSON.snippet : {};
        var videoId = (snippet.resourceId && snippet.resourceId.videoId) ||
            (itemJSON && itemJSON.contentDetails && itemJSON.contentDetails.videoId);
        if (!videoId) return null;
        if (responseFeed.feedTitle === 'YouTube playlist' && snippet.channelTitle) {
            responseFeed.feedTitle = 'YouTube - ' + trim11(snippet.channelTitle);
        }
        var title = trim11(snippet.title || 'Untitled YouTube video');
        return {
            guid: 'youtube:video:' + videoId,
            title: title || 'Untitled YouTube video',
            url: 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId),
            description: truncateDescription(snippet.description || ''),
            pubDate: snippet.publishedAt ||
                (itemJSON.contentDetails && itemJSON.contentDetails.videoPublishedAt) || new Date()
        };
    }).filter(Boolean);
    responseFeed.moreStories = playlistId
        ? 'https://www.youtube.com/playlist?list=' + encodeURIComponent(playlistId)
        : 'https://www.youtube.com/';
    responseFeed.faviconURL = 'https://www.youtube.com/favicon.ico';
    responseFeed.ttl = 0;
    responseFeed.pubDate = newItems.length && newItems[0].pubDate
        ? createDate(newItems[0].pubDate) : new Date();
    return processItems(data, newItems);
}

function populateFromJSON(data, jsonData, txt, txtHash) {
    // Google API 的错误（Key 无效、配额用尽、播放列表不存在）在 error.message 里，
    // 直接把原因抛出来，比"Unsupported JSON response"更容易定位问题。
    if (jsonData && jsonData.error) {
        var apiError = jsonData.error;
        var apiMessage = typeof apiError === 'string'
            ? apiError
            : (apiError.message || 'unknown API error');
        // reason 是原因（keyInvalid / quotaExceeded 等），location 指出具体哪个请求参数非法
        // （key / playlistId / maxResults），后者才是 "Invalid Value" 这类报错的排错关键。
        var firstError = apiError && apiError.errors && apiError.errors[0];
        var apiReason = firstError && firstError.reason;
        var apiLocation = firstError && firstError.location;
        var apiDetail = [apiReason, apiLocation].filter(Boolean).join(': ');
        throw new Error('API error: ' + apiMessage + (apiDetail ? ' (' + apiDetail + ')' : ''));
    }
    // 不把任意 JSON API 错当成 JSON Feed，避免空解析覆盖已有订阅条目。
    var isYouTube = isYouTubeDataApiResponse(jsonData);
    if (!isYouTube && (!jsonData || !Array.isArray(jsonData.items))) {
        throw new Error('Unsupported JSON response: expected JSON Feed or YouTube playlistItems API data.');
    }
    if (!hasContentChanged(data, txt, txtHash)) return false;
    if (isYouTube) return populateFromYouTubeDataAPI(data, jsonData);

    var responseFeed = data.response.feed;
    responseFeed.feedTitle = jsonData.title || "Unknown Feed";
    responseFeed.moreStories = jsonData.home_page_url || getRootURL(data.url);
    var jsonIcon = jsonData.icon || jsonData.favicon || '';
    responseFeed.faviconURL = jsonIcon ? resolveFeedUrl(jsonIcon, data.url) : '';
    if (!responseFeed.faviconURL && responseFeed.moreStories) {
        responseFeed.faviconURL = getRootURL(responseFeed.moreStories) + "/favicon.ico";
    }
    responseFeed.ttl = 0;
    if (jsonData.items.length > 0 && jsonData.items[0].date_published) {
        responseFeed.pubDate = createDate(jsonData.items[0].date_published);
    } else {
        responseFeed.pubDate = new Date();
    }
    var newItems = jsonData.items.map(itemJSON => getFeedItemFromJSON(itemJSON));
    return processItems(data, newItems);
}

function getInner(parnt, dflt) {
	var rc = dflt;
	if (parnt) rc = parnt.textContent || (parnt.firstChild ? parnt.firstChild.nodeValue : '');
	return rc || dflt;
}

function getFeedItemFromXML(itemXML, data) {
	var newItem = {};
	var descNode = findDirectChildByLocalName(itemXML, ['description', 'content', 'summary', 'encoded']);
	newItem.description = truncateDescription(descNode ? descNode.textContent : '');
	var titleNode = findDirectChildByLocalName(itemXML, ['title']);
	newItem.title = trim11((titleNode ? titleNode.textContent : '') || "Unknown title") || undefined;
	var linkNode = findBestLinkNode(itemXML);
	var itemUrlString = linkNode ? (linkNode.getAttribute("href") || getInner(linkNode, '')) : '';
	itemUrlString = trim11(itemUrlString);
	if (itemUrlString) {
		try { newItem.url = new URL(itemUrlString, data.url || data.feed.baseURL).href; }
		catch(e) { newItem.url = itemUrlString; }
	} else {
		newItem.url = undefined;
	}
	// date/issued/modified/published 覆盖 RSS 1.0 的 dc:date 与 Atom 的 issued/modified/published
	var pubDateNode = findDirectChildByLocalName(itemXML, ['pubdate', 'updated', 'date', 'issued', 'modified', 'published']);
	var pubDateContent = pubDateNode ? pubDateNode.textContent : '';
	// 缺失条目日期时优先沿用 Feed 级日期，而不是每轮刷新取“当前时间”
	newItem.pubDate = pubDateContent ? createDate(pubDateContent)
		: ((data && data.response && data.response.feed && data.response.feed.pubDate) || new Date());
	var guidNode = findDirectChildByLocalName(itemXML, ['guid', 'id']);
	let guidStr = trim11(guidNode ? guidNode.textContent : '');
	if (!guidStr) guidStr = newItem.url || `gen:title|${newItem.title}`;
	newItem.guid = guidStr;
	return newItem;	
}

function getFeedItemFromJSON(itemJSON) {
    var newItem = {};
    newItem.title = trim11(itemJSON.title || 'Untitled');
    newItem.url = itemJSON.url || itemJSON.external_url;
    newItem.description = truncateDescription(itemJSON.content_html || itemJSON.content_text || (itemJSON.summary || ''));
    newItem.pubDate = itemJSON.date_published ? createDate(itemJSON.date_published) : new Date();
    newItem.guid = itemJSON.id; 
    if (!newItem.guid) newItem.guid = newItem.url || `gen:no-id|${newItem.title}`;
    return newItem;
}

// ===================================================================
// ==================== 4. 统一的差异计算逻辑 =======================
// ===================================================================

// 内容指纹：仅在 guid 冲突时用于区分条目（FNV-1a 32 位，feedWorker 内自包含，不依赖 feed.js）
function contentFingerprint(item) {
	var s = (item.title || '') + '\u0001' + (item.url || '') + '\u0001' + (item.description || '');
	var h = 2166136261;
	for (var i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h.toString(16);
}

function processItems(data, newItems) {
	var response = data.response;
	var feed = data.feed;
	var responseFeed = response.feed;
	responseFeed.updateCycleId++;

	var newItemGuids = [];
	var newItemsByGuid = {};
	var additions = 0, deletions = 0, mods = 0, moves = 0;

	(newItems || []).forEach(function(newItem) {
		if (!newItem.guid) return;
		if (newItemsByGuid[newItem.guid]) {
			// 第一条保留原始 GUID；后续同 GUID 条目按内容指纹区分。
			var fingerprint = contentFingerprint(newItem);
			if (contentFingerprint(newItemsByGuid[newItem.guid]) === fingerprint) return;
			var discriminatedGuid = newItem.guid + '#' + fingerprint;
			if (newItemsByGuid[discriminatedGuid]) return;
			newItem.guid = discriminatedGuid;
		}
		var oldItem = feed.itemsByGuid[newItem.guid];
		if (oldItem) {
			if (oldItem.title != newItem.title || oldItem.url != newItem.url || oldItem.description != newItem.description) {
				mods++;
				newItem.modified = true;
			}
		} else {
			additions++;
			newItem.added = true;
		}
		newItemGuids.push(newItem.guid);
		newItemsByGuid[newItem.guid] = newItem;
	});

	var newGuidsSet = new Set(newItemGuids);
	var newDeletedItems = [];
	(feed.itemGuids || []).forEach(function(oldGuid) {
		if (!newGuidsSet.has(oldGuid)) {
			deletions++;
			newDeletedItems.push(oldGuid);
		}
	});

	// 与原版一致：不计算条目移动；只有内容/增删变化才替换条目集合。
	moves = 0;
	var changed = additions > 0 || deletions > 0 || mods > 0;
	if (changed) {
		responseFeed.itemsByGuid = newItemsByGuid;
		responseFeed.itemGuids = newItemGuids;
		responseFeed.deletedItems = newDeletedItems;
	} else {
		response.metadataChanged = true;
	}
	responseFeed.stats = {additions: additions, deletions: deletions, moves: moves, mods: mods};
	return changed;
}