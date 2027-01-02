/**
 * RSS Live Links - CORS 代理回退机制
 */
 
// 可用的代理服务列表（按优先级排序）
// 注意：corsproxy.io 的公开免费层已要求 API key，匿名调用返回 401，故移除。
// 注意：原先第一顺位的自建 Cloudflare Worker 端点已无法确认可用，一并移除。
// githubOnly 的条目只对 GitHub 上的订阅生效。GitHub 订阅（开关开启时）的固定顺序是
// gh-proxy.com -> 直连 -> CORS 代理（自定义 -> allorigins）；
// 非 GitHub 订阅是 直连 -> CORS 代理。
// 注意：扩展发出的请求本来就经过浏览器代理扩展（ZeroOmega/Clash 等）转发，
// “直连”已经是代理规则决定后的连接，因此不再单独重复一次同地址请求。
var CORS_PROXY_SERVICES = [
    {
        name: 'gh-proxy.com',
        githubOnly: true,
        // 第三方服务，但按用户要求始终启用（不受“允许第三方 CORS 代理”开关限制）
        thirdParty: false,
        format: url => `https://gh-proxy.com/${url}`
    },
    {
        name: 'allorigins.win',
        thirdParty: true,
        format: url => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`
    }
];

// GitHub 上的订阅：github.com/*、*.github.io、*githubusercontent.com（raw/gist/objects 等）
function isGitHubUrl(url) {
    var host;
    try {
        host = new URL(url).hostname.toLowerCase();
    } catch (e) {
        return false;
    }
    return /(^|\.)github\.com$/.test(host)
        || /(^|\.)githubusercontent\.com$/.test(host)
        || /(^|\.)github\.io$/.test(host);
}

// 订阅地址里常带 API Key / token。日志、错误信息和第三方代理都不该拿到明文，
// 统一走这里脱敏（同时适用于 URL 与错误正文）。
function redactSecrets(text) {
    if (typeof text !== 'string' || !text) return text;
    return text.replace(/(^|[^A-Za-z0-9_-])(key|api_key|apikey|token|access_token|secret)=([^&#\s"']*)/gi,
        function(match, prefix, name) { return prefix + name + '=***'; });
}

// Google API（YouTube Data API 等）的地址里带着 API Key，绝不交给第三方公共代理。
function isGoogleApiUrl(url) {
    try {
        return /(^|\.)googleapis\.com$/.test(new URL(url).hostname.toLowerCase());
    } catch (e) {
        return false;
    }
}

// 是否允许使用第三方公共 CORS 代理（默认允许；可在设置页关闭，避免订阅地址交给第三方）
var allowThirdPartyProxy = true;
function setAllowThirdPartyProxy(allow) {
    allowThirdPartyProxy = !!allow;
}

// GitHub 订阅是否先经 gh-proxy.com 中转（默认开启；可在设置页关闭，改为常规直连优先）
var allowGitHubProxy = true;
function setGitHubProxyEnabled(allow) {
    allowGitHubProxy = !!allow;
}

/*
 * 用户自填的 CORS 代理（设置页"自定义 CORS 代理"）。
 * 支持 {url} 或 %url% 占位符；两者都没有时按“前缀”处理，直接把编码后的订阅地址拼在后面。
 * 自定义代理视为本机/自有服务，不受“允许第三方代理”开关限制。
 */
var customCorsProxyTemplate = "";
var MAX_FEED_RESPONSE_BYTES = 5 * 1024 * 1024;

function buildCustomProxyService(template) {
    var value = String(template || "").trim();
    if (!value) return null;
    if (!/^https?:\/\//i.test(value)) throw new Error("Custom CORS proxy must use http:// or https://");
    return {
        name: 'custom',
        thirdParty: false,
        format: function(url) {
            var encoded = encodeURIComponent(url);
            if (value.indexOf('{url}') !== -1) return value.split('{url}').join(encoded);
            if (value.indexOf('%url%') !== -1) return value.split('%url%').join(encoded);
            return value + encoded;
        }
    };
}

function setCustomCorsProxy(template) {
    var service;
    try {
        service = buildCustomProxyService(template);
    } catch (error) {
        console.warn("Ignoring invalid custom CORS proxy configuration:", error);
        service = null;
    }
    var nextServices = CORS_PROXY_SERVICES.filter(function(item) { return item.name !== "custom"; });
    customCorsProxyTemplate = service ? String(template).trim() : "";
    if (service) {
        var insertAt = 0;
        while (insertAt < nextServices.length && nextServices[insertAt].githubOnly) insertAt++;
        nextServices.splice(insertAt, 0, service);
    }
    // 原子替换数组引用；已开始的请求持有自己的 proxyPlan 快照。
    CORS_PROXY_SERVICES = nextServices;
}

function isProxyAllowed(index, url) {
    if (index < 0 || index >= CORS_PROXY_SERVICES.length) return false;
    var service = CORS_PROXY_SERVICES[index];
    if (service.githubOnly && (!allowGitHubProxy || !isGitHubUrl(url))) return false;
    // 带 API Key 的 Google API 地址不外发给第三方代理
    if (service.thirdParty && isGoogleApiUrl(url)) return false;
    return !service.thirdParty || allowThirdPartyProxy;
}

function nextAllowedProxyIndex(from, url) {
    var n = CORS_PROXY_SERVICES.length;
    for (var k = 0; k < n; k++) {
        var i = (from + k) % n;
        if (isProxyAllowed(i, url)) return i;
    }
    return -1;
}

function allowedProxyCount(url) {
    var count = 0;
    for (var i = 0; i < CORS_PROXY_SERVICES.length; i++) {
        if (isProxyAllowed(i, url)) count++;
    }
    return count;
}

// 不绕回的版本：只往列表后面找，保证同一次请求里已经试过的代理不会被重复尝试。
function nextAllowedProxyIndexFrom(from, url) {
    for (var i = Math.max(0, from); i < CORS_PROXY_SERVICES.length; i++) {
        if (isProxyAllowed(i, url)) return i;
    }
    return -1;
}

function proxyCountFrom(from, url) {
    var count = 0;
    for (var i = Math.max(0, from); i < CORS_PROXY_SERVICES.length; i++) {
        if (isProxyAllowed(i, url)) count++;
    }
    return count;
}

function parseRetryAfter(value) {
    if (!value) return 0;
    var seconds = Number(value);
    var target = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(value);
    return Number.isFinite(target) ? Math.max(0, target - Date.now()) : 0;
}

function XMLHttpRequestManager() {
    this.requestQueue = [];
    this.retryQueue = [];
    this.activeRequests = 0;
    this.maxRunning = 4;
    this.failedUntil = new Map();
    this.inFlight = new Map();
    this.permanentFailureCooldownMs = 15 * 60 * 1000;
}

XMLHttpRequestManager.prototype.setMaxRunning = function(maxRunning) {
    this.maxRunning = Math.max(1, parseInt(maxRunning, 10) || 4);
    // 配置在刷新过程中变化时，立即填满新增的并发槽位，而不是等当前请求逐个完成。
    this._runNextInQueue();
};

XMLHttpRequestManager.prototype._requestFinished = function() {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this._runNextInQueue();
};

XMLHttpRequestManager.prototype._runNextInQueue = function() {
    // 构造 XMLHttpRequestor 时可能同步失败并再次释放槽位。用泵锁避免重入，
    // 由当前循环继续补位，确保并发上限内的空闲槽位一次性填满。
    if (this._pumpingQueue) return;
    this._pumpingQueue = true;
    try {
        while (this.activeRequests < this.maxRunning &&
            (this.requestQueue.length > 0 || this.retryQueue.length > 0)) {
            const requestData = this.requestQueue.length > 0 ? this.requestQueue.shift() : this.retryQueue.shift();
            if (!requestData) break;
            this.activeRequests++;
            const now = Date.now();
            if (!requestData.firstStartedAt) {
                requestData.firstStartedAt = now;
                requestData.queueWaitMs = Math.max(0, now - (requestData.queuedAt || now));
            } else {
                requestData.retryQueueWaitMs = (requestData.retryQueueWaitMs || 0) +
                    Math.max(0, now - (requestData.requeuedAt || now));
            }
            new XMLHttpRequestor(this, requestData);
        }
    } finally {
        this._pumpingQueue = false;
    }
};

XMLHttpRequestManager.prototype._enqueueRequest = function(requestData) {
    const score = Math.max(0, Number(requestData.priorityScore) || 0);
    if (score > 0) {
        // 高分优先；同分保持先到先服务，普通请求排在优先队列之后。
        const index = this.requestQueue.findIndex(function(item) {
            return (Number(item.priorityScore) || 0) < score;
        });
        if (index < 0) this.requestQueue.push(requestData);
        else this.requestQueue.splice(index, 0, requestData);
    } else {
        this.requestQueue.push(requestData);
    }
};

// 重试仍保持原批次的历史耗时优先级；同分稳定 FIFO。
// 重试队列与正常队列分离，正常请求仍始终先于重试请求执行。
XMLHttpRequestManager.prototype._enqueueRetryRequest = function(requestData) {
    const score = Math.max(0, Number(requestData.priorityScore) || 0);
    if (score > 0) {
        const index = this.retryQueue.findIndex(function(item) {
            return (Number(item.priorityScore) || 0) < score;
        });
        if (index < 0) this.retryQueue.push(requestData);
        else this.retryQueue.splice(index, 0, requestData);
    } else {
        this.retryQueue.push(requestData);
    }
};

// 订阅地址多为手工粘贴：首尾空格、成对引号、零宽字符都会让服务端
// （典型是 Google API）直接返回 "Invalid Value"，这里做一次最小清洗。
var loggedUrlFixes = new Set();

function sanitizeFeedUrl(url) {
    if (typeof url !== "string") return url;
    var cleaned = url.trim().replace(/[\u200b-\u200d\ufeff]/g, "");
    // 整条地址被引号/反引号包起来时（从文档里复制常见），必须先剥掉外层，
    // 否则 new URL() 直接解析失败，脏地址会原样发出去。
    cleaned = cleaned.replace(/^["'`\s]+/, "").replace(/["'`\s]+$/, "");
    // 从网页/文档里复制来的 API 地址常带 HTML 转义，&amp; 会让后续参数全部错位
    // （Google 收到的 key 变成 "amp;key"，于是报 Invalid Value）。
    if (cleaned.indexOf("&amp;") !== -1) cleaned = cleaned.split("&amp;").join("&");
    if (/[\s"'`]/.test(cleaned)) {
        try {
            var parsed = new URL(cleaned);
            parsed.searchParams.forEach(function(value, key) {
                var next = value.trim().replace(/^["'`]+|["'`]+$/g, "");
                if (next !== value) parsed.searchParams.set(key, next);
            });
            cleaned = parsed.toString();
        } catch (e) { /* 非法 URL 原样交给后续请求去报错 */ }
    }
    if (cleaned !== url && !loggedUrlFixes.has(cleaned)) {
        loggedUrlFixes.add(cleaned);
        console.log('[RSS Live Links] sanitized feed URL:', redactSecrets(cleaned));
    }
    return cleaned;
}

XMLHttpRequestManager.prototype.runRequest = function(url, context, doneFunc, failFunc, timeout, preferProxy, priority) {
    url = sanitizeFeedUrl(url);
    const priorityScore = priority === true
        ? Number.MAX_SAFE_INTEGER
        : Math.max(0, Number(priority) || 0);
    const existing = this.inFlight.get(url);
    if (existing) {
        existing.subscribers.push({ context: context, doneFunc: doneFunc, failFunc: failFunc });
        if (priorityScore > 0) {
            existing.priorityScore = Math.max(Number(existing.priorityScore) || 0, priorityScore);
            let queued = this.requestQueue.findIndex(item => item.url === url);
            if (queued >= 0) this.requestQueue.splice(queued, 1);
            else {
                queued = this.retryQueue.findIndex(item => item.url === url);
                if (queued >= 0) this.retryQueue.splice(queued, 1);
            }
            if (queued >= 0) this._enqueueRequest(existing);
        }
        return;
    }
    const cooldownUntil = this.failedUntil.get(url) || 0;
    if (cooldownUntil > Date.now() && priority !== true) {
        failFunc(context, 'Feed is cooling down after HTTP 404/410; retry available in ' + Math.ceil((cooldownUntil - Date.now()) / 1000) + ' seconds');
        return;
    }
    if (priority === true) this.failedUntil.delete(url);
    // GitHub 订阅（开关开启时）固定 gh-proxy.com -> 直连 -> CORS 代理，共三次尝试；
    // 其他订阅是 直连 -> CORS 代理，代理偏好沿用历史记录。
    // GitHub 不沿用历史“代理优先”，每次都从 gh-proxy 开始。
    const proxied = (allowGitHubProxy && isGitHubUrl(url)) || !!preferProxy;
    // 带 API Key 的 Google API 地址不进入任何第三方代理计划，只能直连。
    const proxyPlan = CORS_PROXY_SERVICES.filter(function(service) {
        return (!service.githubOnly || (allowGitHubProxy && isGitHubUrl(url))) &&
            (!service.thirdParty || (allowThirdPartyProxy && !isGoogleApiUrl(url)));
    });
    const firstProxy = proxied && proxyPlan.length > 0 ? 0 : -1;
    const proxyCount = proxyPlan.length;
    const requestData = {
        url,
        context,
        doneFunc,
        failFunc,
        timeout,
        priorityScore,
        isProxied: proxied && firstProxy >= 0,
        proxyIndex: firstProxy,
        proxyPlan: proxyPlan,
        directTried: !(proxied && firstProxy >= 0),
        retryCount: 0,
        attemptHistory: [],
        startedAt: 0,
        totalBudgetMs: Math.max(1, parseInt(timeout, 10) || 45) * 1000 * (Math.max(1, (proxied && firstProxy >= 0) ? proxyCount : (proxyCount + 1)) + 1),
        retryAfterMs: 0,
        subscribers: [],
        completed: false,
        queuedAt: Date.now(),
        firstStartedAt: 0,
        queueWaitMs: 0,
        retryQueueWaitMs: 0,
        requeuedAt: 0,
        maxAttempts: (proxied && firstProxy >= 0) ? proxyCount : (proxyCount + 1)
    };
    this.inFlight.set(url, requestData);
    this._enqueueRequest(requestData);
    this._runNextInQueue();
};

function XMLHttpRequestor(manager, requestData) {
    this.manager = manager;
    this.requestData = requestData;
    this.isRetrying = false;
    this.slotReleased = false;
    this.failed = false;
    this.directFetchTried = false;
    this._run();
}

// 并发槽位只归还一次：避免 loadend / onerror / catch 多路径重复归还导致
// activeRequests 计数错乱，或漏归还导致队列永久停摆。
XMLHttpRequestor.prototype._releaseSlot = function() {
    if (this.slotReleased) return;
    this.slotReleased = true;
    this.manager._requestFinished();
};

// 将实际请求生命周期耗时回写到 Feed。起点是请求真正取得并发槽位的时刻，
// 不包含初始队列等待；重试与重试排队时间计入，便于下一轮优先启动历史长尾源。
XMLHttpRequestor.prototype._recordFeedDuration = function() {
    const startedAt = this.requestData.startedAt || this.requestData.firstStartedAt;
    if (!startedAt) return;
    const duration = Math.max(0, Date.now() - startedAt);
    const contexts = [this.requestData.context].concat(
        (this.requestData.subscribers || []).map(function(subscriber) { return subscriber.context; })
    );
    contexts.forEach(function(context) {
        const feed = context && context.testing && context.testing.feed;
        if (!feed) return;
        const previous = Number(feed._avgRequestDurationMs) || 0;
        // 指数移动平均，降低单次网络抖动对后续队列排序的影响。
        feed._avgRequestDurationMs = previous > 0 ? previous * 0.7 + duration * 0.3 : duration;
    });
};

// 终止失败：统一出口，保证只回调一次、只归还一次槽位
XMLHttpRequestor.prototype._fail = function(errorMessage) {
    if (this.failed || this.requestData.completed) return;
    this.failed = true;
    this._recordFeedDuration();
    this.manager.inFlight.delete(this.requestData.url);
    if (this.requestData.context) this.requestData.context.retryAfterMs = this.requestData.retryAfterMs || 0;
    const lastAttempt = this.requestData.attemptHistory[this.requestData.attemptHistory.length - 1];
    if (lastAttempt && !lastAttempt.proxied && (lastAttempt.status === 404 || lastAttempt.status === 410)) {
        this.manager.failedUntil.set(this.requestData.url, Date.now() + this.manager.permanentFailureCooldownMs);
    }
    this.isRetrying = true;
    const history = (this.requestData.attemptHistory || []).map((item, index) =>
        `#${index + 1} ${item.endpoint}: ${redactSecrets(item.reason)} (HTTP ${item.status}, ${item.durationMs}ms)`
    );
    this._releaseSlot();
    const finalError = 'All attempts failed: ' + redactSecrets(this.requestData.url) + String.fromCharCode(10) + (history.join(String.fromCharCode(10)) || errorMessage);
    this.requestData.failFunc(this.requestData.context, finalError);
    (this.requestData.subscribers || []).forEach(function (subscriber) {
        try { subscriber.failFunc(subscriber.context, finalError); } catch (e) { console.error('Coalesced failure callback failed', e); }
    });
};

XMLHttpRequestor.prototype._completeSuccess = function(doc, text) {
    if (this.failed || this.requestData.completed) return;
    this.requestData.completed = true;
    this._recordFeedDuration();
    this.manager.inFlight.delete(this.requestData.url);
    this._releaseSlot();
    this.requestData.doneFunc(this.requestData.context, doc, text);
    (this.requestData.subscribers || []).forEach(function (subscriber) {
        try { subscriber.doneFunc(subscriber.context, doc, text); } catch (e) { console.error('Coalesced success callback failed', e); }
    });
};

XMLHttpRequestor.prototype._run = function() {
    const { context, isProxied } = this.requestData;

    // 请求真正开始执行（而不是排进队列）时刷新时间戳：
    // 大量请求排队时，队列等待不应被误判为“请求卡死”。
    if (context && context.testing && context.testing.feed) {
        context.testing.feed._loadStartedAt = Date.now();
    }

    if (!this.requestData.startedAt) this.requestData.startedAt = Date.now();
    if (Date.now() - this.requestData.startedAt >= this.requestData.totalBudgetMs) {
        this._fail('Feed total request budget exhausted after ' + Math.round(this.requestData.totalBudgetMs / 1000) + ' seconds');
        return;
    }

    // 直连优先用 fetch：从扩展页发出的 XHR 会把目标站点的 Cookie 一并带上
    // （实测发送了 GitHub 的 user_session / _gh_sess 等登录态），既泄露隐私，
    // 也可能让站点按“登录用户”返回不同结果。fetch 可显式 credentials:'omit'。
    if (!isProxied && !this.directFetchTried && typeof fetch === 'function') {
        this.directFetchTried = true;
        this._runDirectFetch();
        return;
    }
    this._runXhr();
};

// 直接请求只可能是“直连 / fetch 试探”，此处无需额外判断是否经代理。

XMLHttpRequestor.prototype._buildRequestUrl = function() {
    const { url, isProxied, proxyIndex } = this.requestData;
    let requestUrl;
    const proxyPlan = this.requestData.proxyPlan || [];
    if (isProxied && proxyIndex >= 0 && proxyIndex < proxyPlan.length) {
        const proxyService = proxyPlan[proxyIndex];
        // GitHub 订阅每轮都会先走 gh-proxy，属常规首跳；只在回退时才打印，避免刷屏。
        if (this.requestData.attemptHistory.length > 0) {
            console.info(`Using proxy (fallback): ${proxyService.name}`);
        }
        requestUrl = proxyService.format(url);
    } else {
        requestUrl = url;
        const hashIdx = requestUrl.indexOf('#');
        if (hashIdx !== -1) requestUrl = requestUrl.substring(0, hashIdx);
        // 只有直连才追加一次性参数绕开浏览器缓存：
        // 代理地址里这个参数会落到“被代理的目标地址”上，导致 GitHub 每次都视为
        // 新 URL 而返回完整内容（无法 304/无法被代理缓存），白耗两边流量。
        // 内容是否变化的判断本来就靠 source_hash，不依赖缓存击穿。
        // 不改写订阅 URL，避免破坏带签名的查询参数。
    }
    this.effectiveUrl = requestUrl;
    return requestUrl;
};

XMLHttpRequestor.prototype._runDirectFetch = function() {
    const { url, timeout, doneFunc, context } = this.requestData;
    const requestUrl = this._buildRequestUrl();
    const timeoutSeconds = parseInt(timeout, 10);
    const limitMs = (timeoutSeconds > 0 ? timeoutSeconds : 45) * 1000;
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch (e) {} }, limitMs);
    let settled = false;

    const finish = (errMessage, text, status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!errMessage) {
            if (context) context.usedProxy = false;
            this._completeSuccess(null, text);
            return;
        }
        this.requestData.attemptHistory.push({
            endpoint: 'direct(fetch)',
            proxied: false,
            status: status || 0,
            durationMs: Date.now() - startedAt,
            reason: errMessage
        });
        // 明确的客户端/限流响应不应再次直连或转交公共代理：
        // 404/410 是资源不存在，429 是源站限流；继续请求只会放大负载并拖慢整轮刷新。
        if (status === 404 || status === 410 || status === 429) {
            this._fail(errMessage);
            return;
        }
        console.warn(`Direct fetch failed for ${redactSecrets(url)}: ${redactSecrets(errMessage)}; continuing with proxy fallback`);
        this.handleFailure(errMessage, true);
    };

    try {
        fetch(requestUrl, { cache: 'no-store', credentials: 'omit', signal: controller.signal })
            .then(async res => {
                if (!res.ok) {
                    // 带上响应体片段：Google API 之类的错误原因就在 body 里
                    let detail = '';
                    try {
                        const body = await res.text();
                        detail = redactSecrets(String(body || '').replace(/\s+/g, ' ').trim().slice(0, 240));
                    } catch (e) { /* 读不到就算了 */ }
                    const err = new Error('HTTP ' + res.status + (detail ? ': ' + detail : ''));
                    err.httpStatus = res.status;
                    if (res.status === 429 && res.headers) err.retryAfter = res.headers.get('Retry-After');
                    throw err;
                }
                const contentLength = Number(res.headers && res.headers.get("Content-Length")) || 0;
                if (contentLength > MAX_FEED_RESPONSE_BYTES) throw new Error("Feed response exceeds 5 MB limit");
                if (!res.body || typeof res.body.getReader !== "function") {
                    return res.text().then(function(text) {
                        if (new Blob([text]).size > MAX_FEED_RESPONSE_BYTES) throw new Error("Feed response exceeds 5 MB limit");
                        return text;
                    });
                }
                const reader = res.body.getReader(), chunks = [];
                let total = 0;
                return reader.read().then(function consume(part) {
                    if (part.done) {
                        const bytes = new Uint8Array(total);
                        let offset = 0;
                        chunks.forEach(function(chunk) { bytes.set(chunk, offset); offset += chunk.length; });
                        return new TextDecoder().decode(bytes);
                    }
                    total += part.value.byteLength;
                    if (total > MAX_FEED_RESPONSE_BYTES) {
                        reader.cancel().catch(function() {});
                        throw new Error("Feed response exceeds 5 MB limit");
                    }
                    chunks.push(part.value);
                    return reader.read().then(consume);
                });
            })
            .then(text => finish(null, text))
            .catch(err => {
                this._lastRetryAfter = err && err.retryAfter;
                if (this._lastRetryAfter) this.requestData.retryAfterMs = parseRetryAfter(this._lastRetryAfter);
                const msg = (err && err.name === 'AbortError')
                    ? `Timed out after ${Math.round(limitMs / 1000)} seconds`
                    // err.message 里已经带了非 2xx 的响应体片段（Google API 的错误原因就在这里），
                    // 这里不能再退回只报状态码，否则新增的 API 错误提取逻辑白做。
                    : (err && err.httpStatus
                        ? redactSecrets(err.message)
                        : 'Network request failed: ' + redactSecrets(err && err.message ? err.message : String(err)));
                finish(msg, null, err && err.httpStatus);
            });
    } catch (e) {
        finish('Failed to send request: ' + (e && e.message ? e.message : e));
    }
};

XMLHttpRequestor.prototype._runXhr = function() {
    const xhr = new XMLHttpRequest();
    const { timeout, doneFunc, context, isProxied, proxyIndex } = this.requestData;
    const attemptStartedAt = Date.now();
    const requestUrl = this._buildRequestUrl();

    xhr.addEventListener('loadend', () => {
        this._releaseSlot();
    });

    try {
        xhr.open("GET", requestUrl, true);
        xhr.responseType = 'text';
        
        const timeoutSeconds = parseInt(timeout, 10);
        const effectiveTimeoutSeconds = timeoutSeconds > 0 ? timeoutSeconds : 45;
        // 超时值缺失/非法时绝不能设为 0（0 表示"永不超时"）。一旦连接挂起，
        // 该请求会永久占用一个并发槽位，4 次之后整个刷新队列停摆，
        // 表现为"怎么刷新都失败，只有重启扩展才恢复"。
        xhr.timeout = effectiveTimeoutSeconds * 1000;
        
        // 不发送 Cache-Control / Pragma 自定义头：
        // 它们会让请求变成"非简单请求"，部分代理/网关（实测 ZeroOmega + Clash 链路）
        // 会因此把连接中途断开，表现为 HTTP 0 + 约 21 秒后失败，而同样的地址在
        // 标签页或 fetch 中却正常。订阅源自身带 ETag/Cache-Control，浏览器会正常校验。
        
        const recordAttempt = (reason) => {
            const retryAfter = xhr.status === 429 && xhr.getResponseHeader ? xhr.getResponseHeader('Retry-After') : null;
            if (retryAfter) this.requestData.retryAfterMs = parseRetryAfter(retryAfter);
            this.requestData.attemptHistory.push({
                endpoint: isProxied && proxyIndex >= 0 ? ((this.requestData.proxyPlan || [])[proxyIndex] || {}).name || 'proxy' : 'direct',
                proxied: !!isProxied,
                status: xhr.status || 0,
                durationMs: Date.now() - attemptStartedAt,
                reason,
                retryAfter: retryAfter || undefined
            });
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                if (context) context.usedProxy = !!isProxied;
                if (typeof xhr.responseText === "string" && new Blob([xhr.responseText]).size > MAX_FEED_RESPONSE_BYTES) {
                    recordAttempt("Feed response exceeds 5 MB limit");
                    this._fail("Feed response exceeds 5 MB limit");
                    return;
                }
                this._completeSuccess(null, xhr.responseText);
            } else {
                let detail = '';
                try {
                    detail = redactSecrets(String(xhr.responseText || '').replace(/\s+/g, ' ').trim().slice(0, 240));
                } catch (e) { /* 读不到就算了 */ }
                const reason = `HTTP ${xhr.status}${xhr.statusText ? " " + xhr.statusText : ""}${detail ? ': ' + detail : ''}`;
                recordAttempt(reason); this.handleFailure(reason, false);
            }
        };
        xhr.onerror = () => { recordAttempt("Network request failed"); this.handleFailure("Network request failed", true); };
        xhr.ontimeout = () => {
            const reason = `Timed out after ${effectiveTimeoutSeconds} seconds`;
            recordAttempt(reason); this.handleFailure(reason, true);
        };
        xhr.onabort = () => { recordAttempt("Request aborted"); this.handleFailure("Request aborted", true); };
        
        xhr.send();
    } catch (e) {
        // 同步异常不会触发 loadend；handleFailure 内部会归还槽位（且只会归还一次）
        this.handleFailure(`Failed to send request: ${e.message}`);
    }
};

XMLHttpRequestor.prototype.handleFailure = function(errorMessage) {
    if (this.failed) return;
    this._continueFailure(errorMessage);
};

XMLHttpRequestor.prototype._continueFailure = function(errorMessage) {
    if (this.failed) return;
    const { url, isProxied, proxyIndex, retryCount, maxAttempts } = this.requestData;

    // 404/410：订阅地址失效；429：请求被限流。三者都不再转交公共代理重试，
    // 避免重复请求无效地址或放大源站限流，后续由 Feed 的失败退避安排重试。
    // 但代理自己返回的 404/410 不代表源站资源失效（gh-proxy 对不支持的路径会回 404），
    // 只有直连拿到 404/410 才终止整条链路。
    const lastAttempt = this.requestData.attemptHistory[this.requestData.attemptHistory.length - 1];
    if (lastAttempt && !isProxied && (lastAttempt.status === 404 || lastAttempt.status === 410 || lastAttempt.status === 429)) {
        this._fail(errorMessage);
        return;
    }

    // 代理优先的源（GitHub 订阅固定先走 gh-proxy）：代理失败且本轮还没试过直连时，
    // 补一次直连再继续后面的代理。公共代理经常返回 522，而用户切换代理节点后
    // 直连往往已经恢复；不补直连会让这类订阅被历史偏好永久锁在失效的代理上。
    if (isProxied && !this.requestData.directTried) {
        console.warn(`Proxy attempt failed for ${redactSecrets(url)}, trying direct before giving up (${redactSecrets(errorMessage)})`);
        this.isRetrying = true;
        this.requestData.retryCount = retryCount + 1;
        // 这次直连 + 当前代理之后的剩余代理（GitHub 之后还要再走 CORS 代理）
        this.requestData.maxAttempts = retryCount + 2 + Math.max(0, (this.requestData.proxyPlan || []).length - proxyIndex - 1);
        // 直连失败后从当前代理的下一个继续，避免绕回把 gh-proxy 再试一遍
        this.requestData.proxyRestartIndex = proxyIndex + 1;
        this.requestData.isProxied = false;
        this.requestData.proxyIndex = -1;
        this.requestData.directTried = true;
        this.requestData.isRetrying = true;
        this.requestData.requeuedAt = Date.now();
        this.manager._enqueueRetryRequest(this.requestData);
        this._releaseSlot();
        return;
    }

    // 尝试次数 = 1 次直连 + 每个代理各 1 次（代理优先时只有各代理）
    if (retryCount + 1 >= maxAttempts) {
        this._fail(errorMessage);
        return;
    }

    this.isRetrying = true;
    this.requestData.retryCount = retryCount + 1;

    if (isProxied) {
        // 代理请求失败 - 尝试下一个允许使用的代理
        const nextProxyIndex = proxyIndex + 1 < (this.requestData.proxyPlan || []).length ? proxyIndex + 1 : -1;
        if (nextProxyIndex < 0) {
            this._fail(errorMessage);
            return;
        }
        const proxyPlan = this.requestData.proxyPlan || [];
        console.warn(`Proxy ${(proxyPlan[proxyIndex] || {}).name || "unknown"} failed (${redactSecrets(errorMessage)}), switching to: ${(proxyPlan[nextProxyIndex] || {}).name || "unknown"}`);
        this.requestData.proxyIndex = nextProxyIndex;
    } else {
        // 原始请求失败 - 切换到代理模式；代理优先过的源从已试过的代理之后继续
        const firstProxy = this.requestData.proxyRestartIndex || 0;
        if (firstProxy >= (this.requestData.proxyPlan || []).length) {
            this._fail(errorMessage);
            return;
        }
        console.warn(`Direct request failed for ${redactSecrets(url)}, enabling proxy mode (${redactSecrets(errorMessage)})`);
        this.requestData.isProxied = true;
        this.requestData.proxyIndex = firstProxy;
    }

    // 排队顺序：先入队再归还槽位；正常任务队列优先于重试队列。
    this.requestData.isRetrying = true;
    this.requestData.requeuedAt = Date.now();
    this.manager._enqueueRetryRequest(this.requestData);
    this._releaseSlot();
};
