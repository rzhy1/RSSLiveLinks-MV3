/**
 * RSS Live Links - CORS 代理回退机制
 */
 
// 可用的CORS代理服务列表（按优先级排序）
// 注意：corsproxy.io 的公开免费层已要求 API key，匿名调用返回 401，故移除。
// 注意：原先第一顺位的自建 Cloudflare Worker 端点已无法确认可用，一并移除。
const CORS_PROXY_SERVICES = [   
    {
        name: 'allorigins.win',
        thirdParty: true,
        format: url => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`
    }
];

// 是否允许使用第三方公共 CORS 代理（默认允许；可在设置页关闭，避免订阅地址交给第三方）
var allowThirdPartyProxy = true;
function setAllowThirdPartyProxy(allow) {
    allowThirdPartyProxy = !!allow;
}

function isProxyAllowed(index) {
    if (index < 0 || index >= CORS_PROXY_SERVICES.length) return false;
    return !CORS_PROXY_SERVICES[index].thirdParty || allowThirdPartyProxy;
}

function nextAllowedProxyIndex(from) {
    var n = CORS_PROXY_SERVICES.length;
    for (var k = 0; k < n; k++) {
        var i = (from + k) % n;
        if (isProxyAllowed(i)) return i;
    }
    return -1;
}

function allowedProxyCount() {
    var count = 0;
    for (var i = 0; i < CORS_PROXY_SERVICES.length; i++) {
        if (isProxyAllowed(i)) count++;
    }
    return count;
}

function XMLHttpRequestManager() {
    this.requestQueue = [];
    this.activeRequests = 0;
    this.maxRunning = 4;
}

XMLHttpRequestManager.prototype.setMaxRunning = function(maxRunning) {
    this.maxRunning = Math.max(1, parseInt(maxRunning, 10) || 4);
};

XMLHttpRequestManager.prototype._requestFinished = function() {
    this.activeRequests--;
    if (this.requestQueue.length > 0) {
        this._runNextInQueue();
    }
};

XMLHttpRequestManager.prototype._runNextInQueue = function() {
    if (this.activeRequests < this.maxRunning && this.requestQueue.length > 0) {
        const requestData = this.requestQueue.shift();
        if (requestData) {
            this.activeRequests++;
            new XMLHttpRequestor(this, requestData);
        }
    }
};

XMLHttpRequestManager.prototype.runRequest = function(url, context, doneFunc, failFunc, timeout, preferProxy) {
    const proxied = !!preferProxy;
    const firstProxy = proxied ? nextAllowedProxyIndex(0) : -1;
    const proxyCount = allowedProxyCount();
    const requestData = { 
        url, 
        context, 
        doneFunc, 
        failFunc, 
        timeout, 
        isProxied: proxied && firstProxy >= 0,
        proxyIndex: firstProxy,       // -1 表示未使用代理
        retryCount: 0,                // 已重试次数
        attemptHistory: [],
        // 代理优先：只走允许的代理；否则先直连再逐个允许的代理
        maxAttempts: (proxied && firstProxy >= 0) ? proxyCount : (proxyCount + 1)
    };
    this.requestQueue.push(requestData);
    this._runNextInQueue();
};


function XMLHttpRequestor(manager, requestData) {
    this.manager = manager;
    this.requestData = requestData;
    this.isRetrying = false;
    this._run();
}

XMLHttpRequestor.prototype._run = function() {
    const xhr = new XMLHttpRequest();
    const { url, timeout, doneFunc, context, isProxied, proxyIndex } = this.requestData;
    const attemptStartedAt = Date.now();

    xhr.addEventListener('loadend', () => {
        if (!this.isRetrying) {
            this.manager._requestFinished();
        }
    });
    
    // 确定请求URL
    let requestUrl;
    if (isProxied && proxyIndex >= 0 && proxyIndex < CORS_PROXY_SERVICES.length) {
        const proxyService = CORS_PROXY_SERVICES[proxyIndex];
        console.log(`Using proxy: ${proxyService.name}`);
        requestUrl = proxyService.format(url);
        // 防缓存：外层 URL 追加时间戳，避免代理/CDN 直接命中上一次的缓存响应
        requestUrl += (requestUrl.indexOf('?') === -1 ? '?' : '&') + '_rssll_ts=' + Date.now();
    } else {
        requestUrl = url;
    }

    try {
        xhr.open("GET", requestUrl, true);
        xhr.responseType = 'text';
        
        const timeoutSeconds = parseInt(timeout, 10);
        xhr.timeout = timeoutSeconds > 0 ? timeoutSeconds * 1000 : 0; 
        
        // 仅对原始请求禁用缓存
        if (!isProxied) {
            xhr.setRequestHeader("Cache-Control", "no-cache, no-store, max-age=0");
            xhr.setRequestHeader("Pragma", "no-cache");
        }
        
        const recordAttempt = (reason) => {
            this.requestData.attemptHistory.push({
                endpoint: isProxied && proxyIndex >= 0 ? CORS_PROXY_SERVICES[proxyIndex].name : "direct",
                status: xhr.status || 0,
                durationMs: Date.now() - attemptStartedAt,
                reason
            });
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                if (context) context.usedProxy = !!isProxied;
                doneFunc(context, null, xhr.responseText);
            } else {
                const reason = `HTTP ${xhr.status}${xhr.statusText ? " " + xhr.statusText : ""}`;
                recordAttempt(reason); this.handleFailure(reason);
            }
        };
        xhr.onerror = () => { recordAttempt("Network request failed"); this.handleFailure("Network request failed"); };
        xhr.ontimeout = () => {
            const reason = `Timed out after ${timeoutSeconds} seconds`;
            recordAttempt(reason); this.handleFailure(reason);
        };
        xhr.onabort = () => { recordAttempt("Request aborted"); this.handleFailure("Request aborted"); };
        
        xhr.send();
    } catch (e) {
        // 同步异常不会触发 loadend；若 handleFailure 未安排重试，必须手动归还并发槽位
        this.handleFailure(`Failed to send request: ${e.message}`);
        if (!this.isRetrying) {
            this.manager._requestFinished();
        }
    }
};

XMLHttpRequestor.prototype.handleFailure = function(errorMessage) {
    const { url, context, failFunc, isProxied, proxyIndex, retryCount, maxAttempts } = this.requestData;

    // 尝试次数 = 1 次直连 + 每个代理各 1 次（代理优先时只有各代理）
    if (retryCount + 1 >= maxAttempts) {
        const history = (this.requestData.attemptHistory || []).map((item, index) =>
            `#${index + 1} ${item.endpoint}: ${item.reason} (HTTP ${item.status}, ${item.durationMs}ms)`
        );
        failFunc(context, `All attempts failed:\n${history.join("\n") || errorMessage}`);
        return;
    }

    this.isRetrying = true;
    this.requestData.retryCount = retryCount + 1;

    if (isProxied) {
        // 代理请求失败 - 尝试下一个允许使用的代理
        const nextProxyIndex = nextAllowedProxyIndex(proxyIndex + 1);
        if (nextProxyIndex < 0) {
            const history = (this.requestData.attemptHistory || []).map((item, index) =>
                `#${index + 1} ${item.endpoint}: ${item.reason} (HTTP ${item.status}, ${item.durationMs}ms)`
            );
            failFunc(context, `All attempts failed:\n${history.join("\n") || errorMessage}`);
            return;
        }
        console.warn(`Proxy ${CORS_PROXY_SERVICES[proxyIndex].name} failed (${errorMessage}), switching to: ${CORS_PROXY_SERVICES[nextProxyIndex].name}`);
        this.requestData.proxyIndex = nextProxyIndex;
    } else {
        // 原始请求失败 - 切换到代理模式，从第一个允许的代理开始
        const firstProxy = nextAllowedProxyIndex(0);
        if (firstProxy < 0) {
            const history = (this.requestData.attemptHistory || []).map((item, index) =>
                `#${index + 1} ${item.endpoint}: ${item.reason} (HTTP ${item.status}, ${item.durationMs}ms)`
            );
            failFunc(context, `All attempts failed:\n${history.join("\n") || errorMessage}`);
            return;
        }
        console.warn(`Direct request failed for ${url}, enabling proxy mode (${errorMessage})`);
        this.requestData.isProxied = true;
        this.requestData.proxyIndex = firstProxy;
    }

    // 排队顺序：先入队再记完成，避免重试被插到正在等待的订阅源之前反复抢占队首
    this.manager.requestQueue.push(this.requestData);
    this.manager._requestFinished();
};