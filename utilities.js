/**
 * RSS Live Links - an RSS "live bookmark" extension for Google Chrome
 *
 * Copyright 2012 Martin Bartlett
 *
 *    This file is part of RSS Live Links.
 *
 *    RSS Live Links is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Lesser General Public License as published by
 *    the Free Software Foundation, either version 3 of the License, or
 *    (at your option) any later version.
 *
 *    RSS Live Links is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Lesser General Public License for more details.
 *
 *    You should have received a copy of the GNU Lesser General Public License
 *    along with RSS Live Links.  If not, see <http://www.gnu.org/licenses/>.
 *
 * @version 1.0.0
 * @license GNU Lesser General Public License, http://www.gnu.org/copyleft/lesser.html
 * @author  Martin Bartlett
 */
function trim11 (str) {
	if (str) {
		str = str.replace(/^\s+/, '');
		for (var i = str.length - 1; i >= 0; i--) {
			if (/\S/.test(str.charAt(i))) {
				str = str.substring(0, i + 1);
				break;
			}
		}
	}
	return str;
}

var isoDateRE = /([0-9]{4})(-([0-9]{2})(-([0-9]{2})(T([0-9]{2}):([0-9]{2})(:([0-9]{2})(\.([0-9]+))?)?(Z|(([-+])([0-9]{2}):([0-9]{2})))?)?)?)?/;

// 订阅地址里常带 API Key / token：日志、错误信息、界面 tooltip 都不该出现明文。
// 前缀不能是字母/数字/-/_，避免把 monkey=、publickey= 这类普通参数误伤。
var SECRET_PARAM_PATTERN = /(^|[^A-Za-z0-9_-])(api_?key|apikey|access_token|refresh_token|client_secret|private_key|password|passwd|signature|sig|token|secret|key|auth)=([^&#\s"']*)/gi;
function redactSecrets(text) {
	if (typeof text !== 'string' || !text) return text;
	return text.replace(SECRET_PARAM_PATTERN, function(match, prefix, name) {
		return prefix + name + '=***';
	});
}

function timeStampToDate(timestamp) {
	var d = timestamp ? String(timestamp).match(isoDateRE) : null;

	if (d == null) return new Date();

	var offset = 0;
	var dat = new Date(Number(d[1]), 0, 1);

	if (d[3]) { dat.setMonth(Number(d[3]) - 1); }
	if (d[5]) { dat.setDate(Number(d[5])); }
	if (d[7]) { dat.setHours(Number(d[7])); }
	if (d[8]) { dat.setMinutes(Number(d[8])); }
	if (d[10]) { dat.setSeconds(Number(d[10])); }
	if (d[12]) { dat.setMilliseconds(Number("0." + d[12]) * 1000); }
	if (d[13]) {
		if (String(d[13]).toUpperCase() === 'Z') {
			// 以 Z 结尾表示 UTC，偏移量为 0
			offset = 0;
		} else if (d[16] && d[17]) {
			offset = (Number(d[16]) * 60) + Number(d[17]);
			offset *= ((d[15] == '-') ? 1 : -1);
		}
		offset -= dat.getTimezoneOffset();
		var time = (Number(dat) + (offset * 60 * 1000));
		dat.setTime(time);
	}

	return dat;
}


function createDate(str) {
	var dat = new Date(str);
	if (isNaN(dat.getTime())) {
		dat = timeStampToDate(str);
	}
	return dat;
}

function disableSelect(elem) {
	elem.onselectstart = function () { return false; }
	elem.onmousedown = function () { return false; }
}

function unhtml(str) {
	if (!str) return '';
	// 安全修复：原先写入页面内的 #translator 再取 innerText，等于把订阅源里的 HTML 注入到扩展页面 DOM。
	// 这里改用离线的 DOMParser 提取纯文本，不产生任何可执行的 DOM 节点。
	var withBreaks = String(str).replace(/<\s*(br|p|div|li|tr)\b[^>]*>/gi, ' ');
	if (typeof DOMParser !== 'undefined') {
		var doc = new DOMParser().parseFromString(withBreaks, "text/html");
		return (doc.body ? doc.body.textContent : '').replace(/[\f\n\r\t\v\0]/g, ' ');
	}
	// 兜底：无 DOMParser 的环境（如 Web Worker）退化为去标签
	return withBreaks.replace(/<[^>]*>/g, ' ').replace(/[\f\n\r\t\v\0]/g, ' ');
}

function xmlAttrEscape(str) {
	str = str.replace(/&/g, "&amp;");
	str = str.replace(/"/g, "&quot;");
	str = str.replace(/'/g, "&apos;");
	str = str.replace(/</g, "&lt;");
	str = str.replace(/>/g, "&gt;");
	return str;
}

// 同步字符串哈希（非密码学），用于 Feed 内容变更检测。
// 放在 utilities.js 中是因为 feedWorker.js 在 Web Worker 里运行，而 Worker 不加载 feed.js。
function sha256Sync(text) {
	// Simple string hash for change detection (not cryptographic)
	// Used only when crypto.subtle is unavailable
	let hash = 0;
	for (let i = 0; i < text.length; i++) {
		const char = text.charCodeAt(i);
		hash = ((hash << 5) - hash) + char;
		hash = hash & hash; // Convert to 32bit integer
	}
	return 'sync_' + Math.abs(hash).toString(16) + '_' + text.length;
}

function getRootURL(fullURL) {
	try {
		return new URL(fullURL).origin;
	} catch (e) {
		// 兼容非标准字符串：老逻辑对无点号主机（localhost/内网）会退化成 "http:"
		var start_from = fullURL.indexOf(".");
		var slash = fullURL.indexOf("/", start_from);
		return (slash > 0 ? fullURL.substring(0, slash) : fullURL);
	}
}	

function getParentURL(fullURL, start) {
	var slash = fullURL.lastIndexOf("/");
	return (slash >= (start ? start : 0) ? fullURL.substring(0,slash) : fullURL);
}

function getItemTitle(item) {
	if (!item.displayTitle) {
		item.displayTitle = item.title ? trim11(unhtml(item.title)) : "(no title)";
	}
	return item.displayTitle;
}

function sortFeedItems(feedObject, itemArray, sortItemsDefault) {
	var defaultAlg = (sortItemsDefault !== undefined)
		? sortItemsDefault
		: (typeof options !== 'undefined' && options ? options.sortItems : 0);
	var algorithm = (feedObject.sortItems ? (feedObject.sortItems - 1) : defaultAlg);
	if (!algorithm)
		return;

	if (algorithm == 1) {
		itemArray.sort(
			function(item1, item2) {
				var title1 = getItemTitle(item1);
				var title2 = getItemTitle(item2);
				return (title1 ? (title2 ? title1.localeCompare(title2) : 1) : (title2 ? -1 : 0));
			}
		);
	} else if (algorithm < 4) {
		itemArray.sort(
			function(item1, item2) {
				var date1 = item1.pubDate;
				var date2 = item2.pubDate;
				var val = (date1 ? (date2 ? date1.getTime() - date2.getTime() : 1) : (date2 ? -1 : 0));
				return (algorithm == 2 ? val : (0 - val));
			}
		);
	}
}
