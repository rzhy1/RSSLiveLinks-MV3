/**
 * RSS Live Links - an RSS "live bookmark" extension for Google Chrome
 *
 * Copyright 2010 Martin Bartlett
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
/*
 * The Feed and FeedItem objects that isolate the model (the RSS feed and its items) from the
 * presentation.
 */

var feedDelayTime = 0;

/* sha256Sync lives in utilities.js */


// 历史耗时优先调度：先启动预计耗时较长的订阅，减少慢源集中在整轮刷新末尾。
// 稳定排序保留相同耗时订阅的原始顺序；首次刷新无历史样本时保持原顺序。
function getFeedPriorityScore(feed) {
	return Math.max(1, Number(feed && feed._avgRequestDurationMs) || 0);
}

function prioritizeFeedsByHistoricalDuration(feeds) {
	return feeds.map(function(feed, index) {
		return {feed: feed, index: index, duration: Math.max(0, Number(feed._avgRequestDurationMs) || 0)};
	}).sort(function(a, b) {
		return (b.duration - a.duration) || (a.index - b.index);
	}).map(function(entry) {
		return entry.feed;
	});
}

function Feed(name, url, maxEnts, refreshTime, defaultTtl, faviconURL) {
	this.ownerWindow = window;
	this.updated = new Date();
	this.url = url;
	this.name = name;

	/*
	 * Data items required by the web-worker
	 */
	this.data = {};
	this.data.updateCycleId = 0;
	this.data.baseURL = getRootURL(url);
	this.data.parentURL = getParentURL(url, this.data.baseURL.length);
	this.data.deletedItems = [];
	this.data.itemGuids = [];
	this.data.itemsByGuid = {};
	this.data.moreStories = null;
	this.data.txtHash = null;
	this.data.pubDate = null;
	this.data.faviconURL = faviconURL;
	this.data.stats = {additions: 0, deletions: 0, moves: 0, mods: 0};

	this.defaultTtl = defaultTtl;
	this.networkTimeout = 0;
	this.itemsSize = 0;
	// 峰值条目数，用于裁剪已删除条目的状态；未初始化会让 trim(undefined) 永不生效
	this.maxItemsSize = 0;
	this.deletedSeenStates = new DeletedSeenStates();
	this.feedTitle = this.name;
	this._seenStates ={};
	this._unseenCount = 0;
	this._unreadCount = 0;
	this.refreshTime = refreshTime;
	this.ttl = 0;
	this.expire = 0;
	this.maxItems = maxEnts;
	// 代理偏好：直连反复失败后置真，下一轮直接走代理，避免每轮白等一次直连超时
	this.preferProxy = false;
	this._proxyLoads = 0;
	this._failCount = 0;
	this._init();
}

Feed.prototype.getMoreStories = function() {
	return this.data.moreStories;
}

Feed.prototype.getMaxItems = function() {
	return this.maxItems;
}

Feed.prototype.setMaxItems = function(maxEnts) {
	this.maxItems = maxEnts;
	this._trimStoredItems();
	this._setState()
}

/*
 * 条目裁剪：maxItems 只控制展示，原实现会把订阅源返回的所有条目
 * （含完整正文）都留在内存里。这里在入库后只保留上限的 2 倍，多出的
 * 条目既不会显示，也不会再被显示（条目本身不落盘），只会白占内存。
 * maxItems < 0 表示用户显式选择“无限制条目”，保持原行为。
 */
Feed.prototype._trimStoredItems = function() {
	var data = this.data;
	if (!data || !data.itemGuids || !data.itemsByGuid) return;
	var max = this.maxItems;
	if (typeof max !== 'number' || isNaN(max) || max < 0) return;
	var limit = Math.max(1, max) * 2;
	var guids = data.itemGuids;
	if (guids.length <= limit) return;
	var keptGuids = guids.slice(0, limit);
	var keptByGuid = {};
	for (var i = 0; i < keptGuids.length; ++i) {
		var guid = keptGuids[i];
		var item = data.itemsByGuid[guid];
		if (item) keptByGuid[guid] = item;
	}
	data.itemGuids = keptGuids;
	data.itemsByGuid = keptByGuid;
	this.itemsSize = keptGuids.length;
}

Feed.prototype.setDefaultTtl = function(ttl) {
	var myTTL = parseInt(ttl);
	if (isNaN(myTTL)) {
		console.error("Feed.setDefaultTtl ttl invalid: " + ttl);
		return
	}
	// setExpireTimeTTL 读取的是 this.defaultTtl，两处都必须更新，否则改设置后不生效
	this.defaultTtl = myTTL;
	this.data.defaultTtl = myTTL;
	this.setExpireTime();
}

Feed.prototype.setRefreshTime = function(time) {
	if (time != "TTL") {
		var myTime = parseInt(time);
		if (isNaN(myTime)) {
			console.error("Feed.setRefreshTime time invalid: " + time);
			return
		}
		time = myTime;
		if (time < 1) {
			time = 1;
		} else if (time > 1440) {
			time = 1440;
		}
	}
	this.refreshTime = time;
	this.setExpireTime();
}

Feed.prototype.hasUnseen = function() {
	return (this._unseenCount > 0);
}

Feed.prototype.getUnseenCount = function() {
	return this._unseenCount;
}

Feed.prototype.hasUnread = function() {
	return (this._unreadCount > 0);
}

Feed.prototype.getUnreadCount = function() {
	return this._unreadCount
}

Feed.prototype.getItemByGuid =function (guid) {
	return this.data.itemsByGuid[guid];
}

Feed.prototype.getItemCount = function() {
	var max = this.getMaxItems();
	return (max < 0 ? this.itemsSize : Math.min(this.itemsSize, max));
}

Feed.prototype.getItems = function() {
	var myItems = [];
	var itemGuids = this.data.itemGuids;
	var itemsByGuid = this.data.itemsByGuid;
	var myCount = this.getItemCount();
	for (var i = 0; i < myCount; ++i) {
		myItems[i] = itemsByGuid[itemGuids[i]];

	}
	return myItems;
}

Feed.prototype.getSeenStates = function() {
	var states = this.deletedSeenStates.getSeenStates();
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.merge_seen_states_json) {
        try {
            return JSON.parse(rust.merge_seen_states_json(
                JSON.stringify(states), JSON.stringify(this._seenStates || {})
            ));
        } catch (error) {
            console.warn('[RSS Live Links] Rust seen-state merge fallback:', error);
        }
    }
	for (var guid in this._seenStates) {
		states[guid] = this._seenStates[guid];
	}
	return states;
}

Feed.prototype._init = function() {
	this.seen = false;
	this.data.stats = {additions: 0, deletions: 0, moves: 0, mods: 0};
}

Feed.prototype.setExpireTimeTTL = function() {
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.calculate_expire_time_ms_wasm) {
        // 解析失败会得到 NaN，进而让 expire 成为 Invalid Date，
        // 之后 expire.getTime() < now 恒为假 → 该源静默停止自动刷新
        var rawPubDateMs = this.data.pubDate ? new Date(this.data.pubDate.toString()).getTime() : null;
        var pubDateMs = Number.isFinite(rawPubDateMs) ? rawPubDateMs : null;
        var expireMs = rust.calculate_expire_time_ms_wasm(
            this.updated.getTime(), pubDateMs,
            Number(this.data.ttl) || 0, Number(this.defaultTtl) || 0,
            null, Date.now()
        );
        this.expire = new Date(expireMs);
        return;
    }
	var ittl = 5;
	if (this.data.ttl > 0) {
		ittl = this.data.ttl;
	} else if (this.defaultTtl > 0) {
		ittl = this.defaultTtl;
	}
	var now = new Date();
	if (this.data.pubDate) {
		var myPubDate = new Date(this.data.pubDate.toString());
		if (!isNaN(myPubDate.getTime())) {
			myPubDate.setTime(myPubDate.getTime() + (60000 * ittl));
			if (myPubDate.getTime() > now.getTime()) {
				this.expire = myPubDate;
				return;
			}
		}
	} 
	now.setTime(this.updated.getTime()+(60000 * ittl));
	this.expire = now;
}

Feed.prototype.setExpireTime = function() {
	if (this.refreshTime == "TTL") {
		this.setExpireTimeTTL()
	} else {
        var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
        if (rust && rust.calculate_expire_time_ms_wasm) {
            this.expire = new Date(rust.calculate_expire_time_ms_wasm(
                this.updated.getTime(), null, 0, 0, Number(this.refreshTime), Date.now()
            ));
        } else {
			var myDate=new Date();
			myDate.setTime(this.updated.getTime()+(60000 * this.refreshTime));
			this.expire = myDate;
        }
	}
}

Feed.prototype.loadFeed = function(dfltTimeout, priority) {

	// 必须在函数顶部声明：否则变量提升后，正常刷新路径（!this.updating）里
	// rust 恒为 undefined，Rust 的请求代号与代理决策永远不会执行
	var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;

	if (this.updating) {
		// 自愈：一次完整尝试最多是 direct + direct(fetch) + 代理三段，
		// 若请求已经明显超过这个时长仍没有回调，说明它卡在传输层了。
		// 此时不能再拒绝，否则该订阅会永久停在 updating，手动刷新也会被
		// 静默忽略（弹窗只能看到旧错误），只有重载扩展才恢复。
		var myTimeout = (this.networkTimeout > 0 ? this.networkTimeout : parseInt(dfltTimeout, 10)) || 0;
        var staleAfterMs = rust && rust.stale_request_threshold_ms_wasm
            ? rust.stale_request_threshold_ms_wasm(myTimeout)
            : Math.max(90000, (myTimeout > 0 ? myTimeout * 3000 : 120000) + 30000);
		var startedAt = this._loadStartedAt || 0;
		if (startedAt && (Date.now() - startedAt) < staleAfterMs) {
			console.warn("Feed " + this.name + ": Rejecting load request - already loading");
			// 弹窗副本在发起时会乐观地把 updating 置为 true，而这里可能直接拒绝。
			// 若不回推一次快照，弹窗里的 "N 个源读取中" 计数将永远无法归零。
			if (typeof pushToPopup === 'function' && typeof serializeFeed === 'function') {
				pushToPopup({type: 'rssll_event', event: 'feedSync', feed: serializeFeed(this, {includeItems: false}), isUpdated: false});
			}
			return;
		}
		console.warn("Feed " + this.name + ": previous load appears stuck, restarting");
		this._requestGeneration = (rust && rust.next_request_generation_wasm)
            ? rust.next_request_generation_wasm(this._requestGeneration || 0)
            : (this._requestGeneration || 0) + 1;
		this.updating = false;
		this._loadStartedAt = 0;
	}

	this.updating = true;
	this._loadStartedAt = Date.now();
	this._requestGeneration = (rust && rust.next_request_generation_wasm)
        ? rust.next_request_generation_wasm(this._requestGeneration || 0)
        : (this._requestGeneration || 0) + 1;
	this._updatingGeneration = this._requestGeneration;

	if (this.networkTimeout > 0) {
		dfltTimeout = this.networkTimeout;
	}

	// 代理优先：每 10 次强制试一次直连，网络恢复后能自动回到直连
	var usePreferProxy = !!this.preferProxy;
    if (rust && rust.proxy_request_decision_json) {
        var proxyDecision = JSON.parse(rust.proxy_request_decision_json(usePreferProxy, this._proxyLoads || 0));
        usePreferProxy = proxyDecision.usePreferProxy;
        this._proxyLoads = proxyDecision.proxyLoads;
    } else if (usePreferProxy) {
		this._proxyLoads = (this._proxyLoads || 0) + 1;
		if (this._proxyLoads % 10 === 0) usePreferProxy = false;
	}

	var priorityScore = priority === true ? Number.MAX_SAFE_INTEGER : Math.max(0, Number(priority) || 0);
	var request = { feed: this.data, url: this.url, name: this.name, timeout: dfltTimeout, preferProxy: usePreferProxy, requestGeneration: this._requestGeneration, priority: priorityScore };

	localRunRequest("update_feed", request, this);
}

//
// 记录代理偏好：代理成功则记住；直连成功即撤销（说明已能直连）
Feed.prototype._trackProxyPreference = function(data) {
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.proxy_preference_after_result_json) {
        var decision = JSON.parse(rust.proxy_preference_after_result_json(
            !!this.preferProxy, this._proxyLoads || 0, !!data.usedProxy
        ));
        this.preferProxy = decision.usePreferProxy;
        this._proxyLoads = decision.proxyLoads;
        return;
    }
	if (data.usedProxy) {
		this.preferProxy = true;
	} else if (this.preferProxy) {
		this.preferProxy = false;
		this._proxyLoads = 0;
	}
}

Feed.prototype.handleUpdate = function(data) {
	if (data.requestGeneration !== undefined &&
		data.requestGeneration !== (this._requestGeneration || 0)) {
		console.warn("Ignoring stale feed response:", this.name, data.requestGeneration, "current:", this._requestGeneration);
		// 过期响应不参与数据合并，但“成功”这个事实必须用于清除错误状态：
		// 否则会出现请求已经 200、界面却一直红字报错，直到重载扩展。
		if (!data.error && this.error) {
			console.warn("Stale but successful response; clearing error state:", this.name);
			this.setError(undefined);
			if (typeof pushToPopup === 'function' && typeof serializeFeed === 'function') {
				pushToPopup({type: 'rssll_event', event: 'feedSync', feed: serializeFeed(this, {includeItems: false}), isUpdated: false});
			}
		}
		// 若这条过期响应正是把 updating 置真的那次请求，必须复位。
		// 否则该订阅会永久停在 updating 状态，之后手动/自动刷新全部被拒绝，
		// 只有重新加载扩展才能恢复。
		if (this._updatingGeneration === data.requestGeneration) {
			this.updating = false;
			this._updatingGeneration = null;
		}
		return;
	}
	try {
		if (data.error) {
			this._retryAfterMs = Math.max(0, Number(data.retryAfterMs) || 0);
			this.setError(data.error);
			// 代理优先的源整条链路都失败：撤销偏好，下一轮重新从直连试起，
			// 避免代理本身故障时该订阅永久无法恢复
			this.preferProxy = false;
			this._proxyLoads = 0;
			this.endUpdate(false);
		} else if (!data.changed) {
			this.setError(undefined);
			this._trackProxyPreference(data);
			if (data.metadataChanged) {
				this.applyMetadata(data);
			}
			this.endUpdate(false);
		} else {
			this._trackProxyPreference(data);
			// 成功且内容有变化时同样必须清除错误状态：
			// 之前这里漏了 setError(undefined)，导致“请求已经 200、界面却一直红字”，
			// 且不会出现 "Feed recovered" 日志。
			this.setError(undefined);
			this.populate(data);
			this.endUpdate(true);
		}
	} catch (e) {
		// 任何解析/合并异常都不能让 updating 卡在 true
		console.error("Feed " + this.name + ": handleUpdate failed", e);
		if (this.updating) {
			try {
				this.setError("Update failed: " + (e && e.message ? e.message : e));
			} catch (e2) { /* setError 自身异常时忽略 */ }
			try {
				this.endUpdate(false);
			} catch (e3) {
				this.updating = false;
			}
		}
	}
}

Feed.prototype.endUpdate = function(changed) {

	//console.warn("Feed " + this.name + ": running endUpdate");

	this.updating = false;
	this._loadStartedAt = 0;
	this.updated = new Date();
	this.setExpireTime();

	// 失败后的重试节奏与正常刷新解耦：
	// 60s 起，按失败次数翻倍，上限为正常刷新间隔；成功即清零。
	if (this.error) {
		this._failCount = (this._failCount || 0) + 1;
		var normalDelay = this.expire.getTime() - this.updated.getTime();
		var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
        var retryDelay = rust && rust.retry_delay_ms_wasm
            ? rust.retry_delay_ms_wasm(this._failCount, normalDelay)
            : Math.min(60000 * Math.pow(2, this._failCount - 1), Math.max(60000, normalDelay));
		this.expire = new Date(this.updated.getTime() + Math.max(retryDelay, this._retryAfterMs || 0));
		this._retryAfterMs = 0;
	} else {
		this._failCount = 0;
	}

	if (this.updateCallback) {
		this._fireCallback(this.updateCallback, changed);
	}
}

Feed.prototype.setError = function(errorMsg) {

	var oldError = this.error;
	this.error = errorMsg;
	if ((!oldError) && (errorMsg)) {
		console.warn("Feed error: " + this.name + ": " + errorMsg);
	} else if (oldError && (!errorMsg)) {
		console.info("Feed recovered: " + this.name);
	}
	if ((!oldError) && (errorMsg) && this.errorStateCallback) {
		this._fireCallback(this.errorStateCallback);
	} else if (oldError && (!errorMsg) && this.errorStateCallback) {
		this._fireCallback(this.errorStateCallback);
	}
}

Feed.prototype.populate = function(data) {

	//console.warn("Feed " + this.name + ": running populate. sync=" + sync);

	this._init();
	var oldData = this.data;
	var newData = data.feed;
	if (newData.feedTitle && newData.feedTitle != this.feedTitle) {
		this.feedTitle = newData.feedTitle;
	}
	// 订阅名称为空或仍是 URL 时用订阅标题补上（用户自定义过名称则不覆盖）
	if (newData.feedTitle && (!this.name || this.name === this.url)) {
		this.name = newData.feedTitle;
		if (typeof saveOptions === 'function') {
			try { saveOptions(); } catch (e) { /* 保存失败不影响刷新 */ }
		}
	}
	var deletedItems = newData.deletedItems;
    var deletedStateEntries = [];

	if (newData.faviconURL && /^https?:\/\//i.test(newData.faviconURL) && newData.faviconURL != this.imageSrc) {
		var im = new Image();
		var imfeed = this;
		im.onload=function() {
			im.onload = im.onerror = null;
			if (imfeed.image && imfeed.image.parentNode) {
				imfeed.image.src = im.src;
			}
			imfeed.imageSrc = im.src;
			if (typeof pushToPopup === 'function' && typeof serializeFeed === 'function') {
				pushToPopup({type: 'rssll_event', event: 'feedSync', feed: serializeFeed(imfeed, {includeItems: false}), isUpdated: false});
			}
		}
		// 图标地址不可用（404/超时）时释放引用，避免一直挂着加载中的 Image
		im.onerror = function() {
			im.onload = im.onerror = null;
		};
		im.src = newData.faviconURL;
	}

	/*
	 * Clean up deleted items
	 */
	for (var i = 0; i < deletedItems.length; ++i) {
		var guid = deletedItems[i];
		var oldItem = oldData.itemsByGuid[guid];
		if (oldItem) {
			var deletedState = this._seenStates[guid];
			if (deletedState) {
				delete this._seenStates[guid];
				deletedStateEntries.push([guid, deletedState]);
			}
		}
	}

    if (deletedStateEntries.length) this.deletedSeenStates.addDeletedStates(deletedStateEntries);

	this.data = newData;
	this.itemsSize = newData.itemGuids.length;
	if (this.itemsSize > this.maxItemsSize) {
		this.maxItemsSize = this.itemsSize;
	}
	this._trimStoredItems();
	if (this.changesUnseen && newData.itemGuids && newData.itemsByGuid) {
		// 内容被修改的条目重新标记为未查看（选项页“内容变化时重新标记”开关）
		for (var csIdx = 0; csIdx < newData.itemGuids.length; ++csIdx) {
			var csGuid = newData.itemGuids[csIdx];
			var csItem = newData.itemsByGuid[csGuid];
			if (csItem && csItem.modified) {
				this._seenStates[csGuid] = 0;
			}
		}
	}
	this._setState();
	this.deletedSeenStates.trim(this.maxItemsSize);
}

/*
 * 仅提交 Feed 元数据（条目未变化时使用）。
 * 保证标题、主页、TTL、内容哈希等不会因为条目差异为空而被整体丢弃。
 */
Feed.prototype.applyMetadata = function(data) {

	var newData = data.feed;
	if (newData.feedTitle && newData.feedTitle != this.feedTitle) {
		this.feedTitle = newData.feedTitle;
	}
	// 注意：这里不能直接把 faviconURL 写进 imageSrc。
	// faviconURL 可能只是按站点根目录猜测的 /favicon.ico（例如站点返回 404），
	// 直接采用会让界面显示“破图”。交给后台 ensureFeedIcon 校验后再写入。
	if (newData.faviconURL && newData.faviconURL != this.imageSrc) {
		this.data.faviconURL = newData.faviconURL;
	}
	if (newData.moreStories) {
		this.data.moreStories = newData.moreStories;
	}
	if (typeof newData.ttl === 'number') {
		this.data.ttl = newData.ttl;
	}
	if (newData.pubDate) {
		this.data.pubDate = newData.pubDate;
	}
	if (newData.updateCycleId !== undefined) {
		this.data.updateCycleId = newData.updateCycleId;
	}
	if (newData.txtHash) {
		this.data.txtHash = newData.txtHash;
	}
}

Feed.prototype.setSeenStateByGuid = function(guid, state) {
	if (state instanceof Object) {
		state = (state.read ? 2 : (state.seen ? 1 : 0 ));
	}

	//var item = this.data.itemsByGuid[guid];
	//if (item) {
		if (state > 1) {
			this.setRead(guid);
		} else if (state > 0) {
			this.setSeen(guid);
		}
//	} else {
//		this.deletedSeenStates.addDeletedState(guid, state);
//	}
}

Feed.prototype._fireCallback = function(callback, arg) {

	var feed = this;
	function runCallback() {
		try {
			callback(feed, arg);
		} catch (e) {
			// 通知类回调（badge/推送）出错不应沿调用链上溯，
			// 否则会被 handleResponse 捕获并误标为 feed 处理错误
			console.error("Feed callback error: " + e);
		}
	}
	if (feedDelayTime > 0) {
		this.ownerWindow.setTimeout(runCallback, feedDelayTime);
	} else {
		runCallback();
	}
}

Feed.prototype._incrementUnread = function() {
	this._unreadCount++;
	if (this._unreadCount == 1 && this.unreadStateCallback) {
		this._fireCallback(this.unreadStateCallback);
	}
}

Feed.prototype._decrementUnread = function() {
	var cnt = this._unreadCount - 1;
	cnt = cnt < 0 ? 0 : cnt;
	this._unreadCount = cnt;
	if (cnt == 0 && this.unreadStateCallback) {
		this._fireCallback(this.unreadStateCallback);
	}
}

Feed.prototype._incrementUnseen = function() {
	this._unseenCount++;
	if (this._unseenCount == 1 && this.unseenStateCallback) {
		this._fireCallback(this.unseenStateCallback);
	}
}

Feed.prototype._decrementUnseen = function() {
	var cnt = this._unseenCount - 1;
	cnt = cnt < 0 ? 0 : cnt;
	this._unseenCount = cnt;
	if (cnt == 0 && this.unseenStateCallback) {
		this._fireCallback(this.unseenStateCallback);
	}
}

Feed.prototype._setState  = function() {

	var oldUnseenCount = this._unseenCount;
	var oldUnreadCount = this._unreadCount;

	this._unseenCount = 0;
	this._unreadCount = 0;
	var len = this.getItemCount();
	var state;
	for (var i = 0; i < len; ++i) {
		state = this._seenStates[this.data.itemGuids[i]];
		state = state ? state : 0;
		if (state < 2) {
			this._unreadCount++;
			if (state < 1) this._unseenCount++;
		}
	}
	if (this.unseenStateCallback &&
		((oldUnseenCount == 0 && this._unseenCount != 0) 
	  || (oldUnseenCount != 0 && this._unseenCount == 0))) {
		this._fireCallback(this.unseenStateCallback);
	}
	if (this.unreadStateCallback &&
		((oldUnreadCount == 0 && this._unreadCount != 0) 
	  || (oldUnreadCount != 0 && this._unreadCount == 0))) {
		this._fireCallback(this.unreadStateCallback);
	}
}

Feed.prototype.setSeen = function(guid) {
	var state = this._seenStates[guid];
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.seen_state_transition_json) {
        var transition = JSON.parse(rust.seen_state_transition_json(Number(state) || 0, 'setSeen'));
        if (transition.unseenDelta) {
            this._seenStates[guid] = transition.state;
            this._unseenCount = Math.max(0, this._unseenCount + transition.unseenDelta);
            if (this._unseenCount === 0 && this.unseenStateCallback) this._fireCallback(this.unseenStateCallback);
        }
        return;
    }
	if (!state) {
		this._seenStates[guid] = 1;
		this._decrementUnseen();
	}
}

Feed.prototype.isSeen = function(guid) {
	return this._seenStates[guid] > 0;
}

Feed.prototype.setRead = function(guid) {
	var state = this._seenStates[guid];
	state = state ? state : 0;
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.seen_state_transition_json) {
        var transition = JSON.parse(rust.seen_state_transition_json(Number(state) || 0, 'setRead'));
        if (transition.unreadDelta) {
            var wasUnseen = state < 1;
            this._seenStates[guid] = transition.state;
            this._unseenCount = Math.max(0, this._unseenCount + transition.unseenDelta);
            this._unreadCount = Math.max(0, this._unreadCount + transition.unreadDelta);
            if (wasUnseen && this._unseenCount === 0 && this.unseenStateCallback) this._fireCallback(this.unseenStateCallback);
            if (this._unreadCount === 0 && this.unreadStateCallback) this._fireCallback(this.unreadStateCallback);
        }
        return;
    }
	if (state < 2) {
		var wasUnseen = (state < 1);
		this._seenStates[guid] = 2;
		if (wasUnseen) this._unseenCount = this._unseenCount > 0 ? this._unseenCount - 1 : 0;
		this._unreadCount = this._unreadCount > 0 ? this._unreadCount - 1 : 0;
		if (wasUnseen && this._unseenCount == 0 && this.unseenStateCallback) this._fireCallback(this.unseenStateCallback);
		if (this._unreadCount == 0 && this.unreadStateCallback) this._fireCallback(this.unreadStateCallback);
	}
}

Feed.prototype.unsetRead = function(guid) {
	var state = this._seenStates[guid];
	state = state ? state : 0;
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.seen_state_transition_json) {
        var transition = JSON.parse(rust.seen_state_transition_json(Number(state) || 0, 'unsetRead'));
        if (transition.unreadDelta) {
            this._seenStates[guid] = transition.state;
            this._unreadCount += transition.unreadDelta;
            if (this._unreadCount === 1 && this.unreadStateCallback) this._fireCallback(this.unreadStateCallback);
        }
        return;
    }
	if (state == 2) {
		this._seenStates[guid] = 1;
		this._unreadCount++;
		if (this._unreadCount == 1 && this.unreadStateCallback) this._fireCallback(this.unreadStateCallback);
	}
}

Feed.prototype.isRead = function(guid) {
	return this._seenStates[guid] == 2;
}

function DeletedSeenStates () {

	var deletedGuids = [];
	var deletedStates = {};
	var deletedCount = 0;

	this.report = function() {
		return "deletedCount: " + deletedCount + ", deletedSize: " + deletedGuids.length;
	}

	this.getSeenStates = function() {
		var states = {};
		for (var guid in deletedStates) {
			states[guid] = deletedStates[guid];
		}
		return states;
	}

	this.addDeletedStates = function(entries) {
            var validEntries = (entries || []).filter(function(entry) { return entry && entry.length >= 2 && entry[1] > 0; });
            if (!validEntries.length) return;
            var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
            if (rust && rust.add_deleted_states_json) {
                try {
                    var added = JSON.parse(rust.add_deleted_states_json(JSON.stringify(deletedGuids), JSON.stringify(deletedStates), deletedCount, JSON.stringify(validEntries)));
                    deletedGuids = added.deletedGuids;
                    deletedStates = added.deletedStates;
                    deletedCount = added.deletedCount;
                    return;
                } catch (error) {
                    console.warn('[RSS Live Links] Rust deleted-state batch fallback:', error);
                }
            }
            validEntries.forEach(function(entry) {
                var guid = entry[0], state = entry[1];
                if (!deletedStates[guid]) deletedCount++;
                deletedGuids.unshift(guid);
                deletedStates[guid] = state;
            });
        }
        this.addDeletedState = function(guid, state) { this.addDeletedStates([[guid, state]]); }

	this.trim = function (size) {
        // 兜底：size 缺失/非法时不裁剪，避免 undefined 参与比较导致条件永假
        size = Number(size);
        if (!isFinite(size) || size < 0) return;
        var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
        if (rust && rust.trim_deleted_states_json) {
            try {
                var trimmed = JSON.parse(rust.trim_deleted_states_json(
                    JSON.stringify(deletedGuids),
                    JSON.stringify(deletedStates),
                    deletedCount,
                    size
                ));
                if (trimmed.trimmed) {
                    deletedGuids = trimmed.deletedGuids;
                    deletedStates = trimmed.deletedStates;
                    deletedCount = trimmed.deletedCount;
                }
                return;
            } catch (error) {
                console.warn('[RSS Live Links] Rust deleted-state retention fallback:', error);
            }
        }
		var deletedLen = deletedGuids.length;
		if (deletedCount > size || deletedLen > (size * 1.5)) {
			var newDeletedGuids = [];
			var newDeletedStates = {};
			var deletedGuid;
			for (var i = 0; i < deletedLen && newDeletedGuids.length < size; i++) {
				deletedGuid = deletedGuids[i];
				if (deletedGuid 
				&& deletedStates[deletedGuid] 
				&& !newDeletedStates[deletedGuid]) {
					newDeletedGuids.push(deletedGuid);
					newDeletedStates[deletedGuid] = deletedStates[deletedGuid];
				}
			}
			deletedGuids = newDeletedGuids;
			deletedStates = newDeletedStates;
			deletedCount = deletedGuids.length;
		}
	}
}
