(function (global) {
  "use strict";
  var runs = [];
  var activeCycle = null;
  var requests = new Map();
  var transportStarts = new Map();
  var transportCycleStarts = new Map();
  var feeds = new Map();

  function enabled() {
    try { return global.localStorage.getItem("RSSLL_BENCHMARK") === "1"; }
    catch (_) { return false; }
  }

  function memory() {
    var m = global.performance && global.performance.memory;
    if (!m) return null;
    return {
      used_mb: +(m.usedJSHeapSize / 1048576).toFixed(2),
      total_mb: +(m.totalJSHeapSize / 1048576).toFixed(2),
      limit_mb: +(m.jsHeapSizeLimit / 1048576).toFixed(0)
    };
  }

  function beginCycle(items) {
    if (!enabled() || !items || !items.length) return;
    activeCycle = {
      started_at: new Date().toISOString(),
      start_ms: performance.now(),
      started_epoch_ms: Date.now(),
      expected: items.length,
      completed: 0,
      memory_before: memory(),
      memory_during: [],
      feeds: []
    };
    feeds.clear();
    items.forEach(function (item) {
      feeds.set(item.url, { url: item.url, name: item.name, phases: {} });
    });
    console.info("[RSSLL_BENCH] cycle started", items.length, "feeds");
  }

  function requestQueued(url, queue) {
    if (!enabled()) return;
    var item = feeds.get(url);
    if (item) item.queue_at_enqueue = queue || null;
  }

  function requestStarted(url, stats) {
    if (!enabled()) return;
    var now = performance.now();
    transportStarts.set(url, now);
    if (!transportCycleStarts.has(url)) transportCycleStarts.set(url, now);
    var item = feeds.get(url);
    if (!item) return;
    var epochNow = Date.now();
    var cycleStart = activeCycle.started_epoch_ms || epochNow;
    var queuedAt = stats && Number(stats.queued_at_epoch_ms);
    var totalQueueWait = stats && Number(stats.queue_wait_ms) || 0;
    var cycleQueueWait = queuedAt > 0
      ? Math.max(0, epochNow - Math.max(queuedAt, cycleStart))
      : Math.min(totalQueueWait, Math.max(0, epochNow - cycleStart));
    var preexistingQueueWait = queuedAt > 0
      ? Math.max(0, Math.min(epochNow, cycleStart) - queuedAt)
      : Math.max(0, totalQueueWait - cycleQueueWait);
    if (!stats || !stats.retry) {
      item.queue_wait_ms = cycleQueueWait;
      item.queue_wait_total_ms = totalQueueWait;
      item.preexisting_queue_wait_ms = preexistingQueueWait;
    } else {
      var requeuedAt = Number(stats.requeued_at_epoch_ms) || 0;
      var retryCycleWait = requeuedAt > 0
        ? Math.max(0, epochNow - Math.max(requeuedAt, cycleStart))
        : 0;
      var retryPreexistingWait = requeuedAt > 0
        ? Math.max(0, Math.min(epochNow, cycleStart) - requeuedAt)
        : 0;
      item.retry_queue_wait_ms = (item.retry_queue_wait_ms || 0) + retryCycleWait;
      item.retry_queue_wait_total_ms = stats.retry_queue_wait_ms || 0;
      item.preexisting_retry_queue_wait_ms = (item.preexisting_retry_queue_wait_ms || 0) + retryPreexistingWait;
    }
    item.queue_state = stats ? {
      active_requests: stats.active_requests,
      normal_queue_depth: stats.normal_queue_depth,
      retry_queue_depth: stats.retry_queue_depth,
      last_attempt_was_retry: !!stats.retry
    } : null;
    item.attempts = item.attempts || [];
    item.attempts.push({
      started_at_ms: +performance.now().toFixed(2),
      active_requests: stats && stats.active_requests,
      normal_queue_depth: stats && stats.normal_queue_depth,
      retry_queue_depth: stats && stats.retry_queue_depth,
      retry: !!(stats && stats.retry),
      queue_wait_cycle_ms: cycleQueueWait,
      queue_wait_preexisting_ms: preexistingQueueWait,
      queue_wait_total_ms: totalQueueWait
    });
  }

  function beginRequest(url) {
    if (!enabled()) return;
    requests.set(url, performance.now());
    var item = feeds.get(url);
    if (item) item.request_started = performance.now();
  }

  function responseReceived(url) {
    if (!enabled()) return;
    var attemptStart = transportStarts.get(url);
    var cycleStart = transportCycleStarts.get(url);
    var workerStart = requests.get(url);
    var now = performance.now();
    var item = feeds.get(url);
    if (item) {
      if (attemptStart !== undefined) item.phases.last_attempt_ms = +(now - attemptStart).toFixed(2);
      if (cycleStart !== undefined) item.phases.transport_chain_ms = +(now - cycleStart).toFixed(2);
      if (workerStart !== undefined) item.phases.network_wait_ms = +(now - workerStart).toFixed(2);
    }
  }

  function recordPhase(url, name, duration) {
    if (!enabled()) return;
    var item = feeds.get(url);
    if (item) item.phases[name] = +duration.toFixed(2);
  }

  function finishRequest(url, details) {
    if (!enabled()) return;
    var item = feeds.get(url);
    if (item) {
      var start = requests.get(url);
      if (start !== undefined) item.phases.worker_total_ms = +(performance.now() - start).toFixed(2);
      item.changed = !!(details && details.changed);
      item.error = details && details.error ? String(details.error).slice(0, 240) : null;
    }
    requests.delete(url);
    transportStarts.delete(url);
    transportCycleStarts.delete(url);
  }

  function completeFeed(url) {
    if (!enabled() || !activeCycle) return;
    var item = feeds.get(url);
    if (item && !item.completed) {
      item.completed = true;
      activeCycle.completed++;
      activeCycle.feeds.push(item);
      var progress = activeCycle.completed / activeCycle.expected;
      [0.25, 0.5, 0.75].forEach(function (threshold) {
        if (progress >= threshold && !activeCycle.memory_during.some(function (sample) { return sample.threshold === threshold; })) {
          activeCycle.memory_during.push({ threshold: threshold, completed_feeds: activeCycle.completed, heap: memory() });
        }
      });
    }
    if (activeCycle.completed >= activeCycle.expected) {
      var report = {
        started_at: activeCycle.started_at,
        feed_count: activeCycle.expected,
        elapsed_ms: +(performance.now() - activeCycle.start_ms).toFixed(2),
        memory_before: activeCycle.memory_before,
        memory_during: activeCycle.memory_during,
        memory_after: memory(),
        feeds: activeCycle.feeds
      };
      runs.push(report);
      console.info("[RSSLL_BENCH] cycle complete", JSON.stringify(report));
      activeCycle = null;
    }
  }

  global.RSSLLBench = {
    enabled: enabled,
    beginCycle: beginCycle,
    beginRequest: beginRequest,
    requestQueued: requestQueued,
    requestStarted: requestStarted,
    responseReceived: responseReceived,
    recordPhase: recordPhase,
    finishRequest: finishRequest,
    completeFeed: completeFeed,
    export: function () { return JSON.stringify(runs, null, 2); },
    clear: function () { runs.length = 0; },
    status: function () { return { enabled: enabled(), active: !!activeCycle, completedRuns: runs.length }; }
  };
})(window);