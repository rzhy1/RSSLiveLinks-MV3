const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadScript(file, globals = {}) {
  const context = {
    console,
    Date,
    setTimeout,
    clearTimeout,
    ...globals
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  return context;
}

test('scheduler A/B switch changes only ordering and preserves stable FIFO ties', () => {
  const fifoContext = loadScript('feed.js', {
    window: { localStorage: { getItem: key => key === 'RSSLL_SCHEDULER_MODE' ? 'fifo' : null } }
  });
  const lptContext = loadScript('feed.js', {
    window: { localStorage: { getItem: key => key === 'RSSLL_SCHEDULER_MODE' ? 'lpt' : null } }
  });
  const feeds = [
    { name: 'fast', _avgRequestDurationMs: 100 },
    { name: 'slow-a', _avgRequestDurationMs: 900 },
    { name: 'medium', _avgRequestDurationMs: 400 },
    { name: 'slow-b', _avgRequestDurationMs: 900 }
  ];

  assert.deepEqual(
    Array.from(fifoContext.prioritizeFeedsByHistoricalDuration(feeds), feed => feed.name),
    ['fast', 'slow-a', 'medium', 'slow-b']
  );
  assert.deepEqual(
    Array.from(lptContext.prioritizeFeedsByHistoricalDuration(feeds), feed => feed.name),
    ['slow-a', 'slow-b', 'medium', 'fast']
  );
  assert.equal(fifoContext.getFeedPriorityScore(feeds[0]), 0);
  assert.equal(lptContext.getFeedPriorityScore(feeds[0]), 100);
  assert.equal(fifoContext.getFeedPriorityScore(null), 0);
});

test('transport diagnostics retain both direct failure and proxy HTTP 522', async () => {
  const requests = [];
  const outcomes = [
    { type: 'error', status: 0, statusText: '' },
    { type: 'load', status: 522, statusText: 'Origin Connection Time-out' }
  ];

  class FakeXHR {
    constructor() {
      this.listeners = {};
      this.status = 0;
      this.statusText = '';
      requests.push(this);
    }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader() {}
    send() {
      const outcome = outcomes.shift();
      queueMicrotask(() => {
        this.status = outcome.status;
        this.statusText = outcome.statusText;
        if (outcome.type === 'error') this.onerror();
        else this.onload();
        this.listeners.loadend();
      });
    }
  }

  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  let failure = '';
  await new Promise(resolve => {
    manager.runRequest(
      'https://github.com/curl/curl/releases.atom',
      {},
      () => assert.fail('request should fail'),
      (_ctx, error) => { failure = error; resolve(); },
      5,
      false
    );
  });

  assert.match(failure, /direct: Network request failed/);
  assert.match(failure, /allorigins\.win: HTTP 522/);
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /^https:\/\/github\.com\//);
  assert.match(requests[1].url, /^https:\/\/api\.allorigins\.win\//);
});

test('Feed.loadFeed assigns a new generation to every accepted refresh', () => {
  const captured = [];
  const context = loadScript('feed.js', {
    window: {},
    localRunRequest: (_kind, request) => captured.push(request)
  });
  const feed = Object.create(context.Feed.prototype);
  Object.assign(feed, {
    name: 'test',
    url: 'https://example.com/feed.xml',
    data: {},
    updating: false,
    networkTimeout: 0,
    preferProxy: false
  });

  feed.loadFeed(45);
  assert.equal(captured[0].requestGeneration, 1);
  assert.equal(feed.updating, true);

  feed.updating = false;
  feed.loadFeed(45);
  assert.equal(captured[1].requestGeneration, 2);

  feed.updating = false;
  feed.loadFeed(45, 1234);
  assert.equal(captured[2].priority, 1234);
});

test('late response from an older generation cannot mutate Feed state', () => {
  const context = loadScript('feed.js', { window: {} });
  const feed = Object.create(context.Feed.prototype);
  let updates = 0;
  let errors = 0;
  Object.assign(feed, {
    name: 'test',
    _requestGeneration: 3,
    setError: () => { errors++; },
    endUpdate: () => { updates++; }
  });

  feed.handleUpdate({ requestGeneration: 2, error: 'late HTTP 522' });
  assert.equal(errors, 0);
  assert.equal(updates, 0);
});


test('Rust parser rejection falls back to the legacy browser parser without changing the hash first', () => {
  const context = loadScript('feedWorker.js', {
    window: { RSSLLRust: null },
    URL
  });
  const calls = [];
  context.handleResponseLegacy = (data, doc, txt) => calls.push({ data, doc, txt });
  const data = {
    url: 'https://example.com/feed.xml',
    feed: { faviconURL: '' },
    response: { feed: { txtHash: 'old-hash' } }
  };
  const rust = {
    parse_feed_json: () => { throw new Error('unsupported XML construct'); }
  };

  context.handleResponseWithRust(data, '<rss><channel/></rss>', rust);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].data, data);
  assert.equal(calls[0].doc, null);
  assert.equal(calls[0].txt, '<rss><channel/></rss>');
  assert.equal(data.response.feed.txtHash, 'old-hash');
  assert.equal(data.response.error, undefined);
});


for (const status of [404, 410, 429]) {
  test(`HTTP ${status} does not trigger futile public-proxy retries`, async () => {
    const requests = [];
    class FakeXHR {
      constructor() { this.listeners = {}; this.status = 0; requests.push(this); }
      addEventListener(name, callback) { this.listeners[name] = callback; }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        queueMicrotask(() => {
          this.status = status;
          this.statusText = 'test';
          this.onload();
          this.listeners.loadend();
        });
      }
    }
    const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
    const manager = new context.XMLHttpRequestManager();
    let failure = '';
    await new Promise(resolve => {
      manager.runRequest(
        'https://example.com/missing-feed.xml',
        {},
        () => assert.fail('request should fail'),
        (_ctx, error) => { failure = error; resolve(); },
        5,
        false
      );
    });
    assert.match(failure, new RegExp('HTTP ' + status));
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.startsWith('https://example.com/'));
  });
}

test('request queue coalesces duplicate pending URLs and preserves priority ordering', () => {
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {}
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(1);
  const done = () => {};
  const fail = () => {};
  manager.runRequest('https://example.com/active.xml', {}, done, fail, 5, false);
  manager.runRequest('https://example.com/queued.xml', {}, done, fail, 5, false);
  manager.runRequest('https://example.com/queued.xml', {}, done, fail, 5, false);
  assert.equal(manager.activeRequests, 1);
  assert.equal(manager.requestQueue.length, 1);
  assert.equal(manager.requestQueue[0].url, 'https://example.com/queued.xml');
  manager.runRequest('https://example.com/priority.xml', {}, done, fail, 5, false, true);
  assert.equal(manager.requestQueue[0].url, 'https://example.com/priority.xml');
  assert.equal(manager.requestQueue.length, 2);
});


test('HTTP 404/410 failures enter a cooldown while manual priority refresh bypasses it', async () => {
  let requests = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {
      requests++;
      queueMicrotask(() => {
        this.status = 404;
        this.statusText = 'Not Found';
        this.onload();
        this.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  const url = 'https://example.com/retired.xml';
  const fail = (_ctx, error) => error;
  await new Promise(resolve => manager.runRequest(url, {}, () => assert.fail(), () => resolve(), 5, false));
  assert.equal(manager.failedUntil.has(url), true);

  let cooledDown = '';
  manager.runRequest(url, {}, () => assert.fail(), (_ctx, error) => { cooledDown = error; }, 5, false);
  assert.match(cooledDown, /cooling down/);
  assert.equal(requests, 1);

  await new Promise(resolve => manager.runRequest(url, {}, () => assert.fail(), () => resolve(), 5, false, true));
  assert.equal(requests, 2);
});

test('HTTP 429 Retry-After is propagated to the feed retry scheduler', async () => {
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    getResponseHeader(name) { return name === 'Retry-After' ? '120' : null; }
    send() {
      queueMicrotask(() => {
        this.status = 429;
        this.statusText = 'Too Many Requests';
        this.onload();
        this.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  const result = await new Promise(resolve => manager.runRequest(
    'https://example.com/rate-limited.xml',
    {},
    () => assert.fail('request should fail'),
    (ctx, error) => resolve({ ctx, error }),
    5,
    false
  ));
  assert.match(result.error, /HTTP 429/);
  assert.ok(result.ctx.retryAfterMs >= 119000);
  assert.ok(result.ctx.retryAfterMs <= 120000);
});


test('duplicate active feed URLs share one transport and fan out success callbacks', async () => {
  let requests = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; this.status = 200; this.responseText = '<rss/>'; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {
      requests++;
      queueMicrotask(() => {
        this.onload();
        this.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  const url = 'https://example.com/shared.xml';
  const results = [];
  const done = (ctx, _doc, text) => results.push(ctx.id + ':' + text);
  const fail = (_ctx, error) => assert.fail(error);
  manager.runRequest(url, { id: 'first' }, done, fail, 5, false);
  manager.runRequest(url, { id: 'second' }, done, fail, 5, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.deepEqual(results.sort(), ['first:<rss/>', 'second:<rss/>']);
  assert.equal(manager.inFlight.size, 0);
});


for (const status of [520, 522]) {
  test('HTTP ' + status + ' remains eligible for one proxy fallback', async () => {
    const requests = [];
    class FakeXHR {
      constructor() { this.listeners = {}; requests.push(this); }
      addEventListener(name, callback) { this.listeners[name] = callback; }
      open(method, url) { this.url = url; }
      send() {
        const current = this;
        queueMicrotask(() => {
          current.status = requests.length === 1 ? status : 200;
          current.responseText = '<rss/>';
          if (current.status === 200) current.onload();
          else current.onload();
          current.listeners.loadend();
        });
      }
    }
    const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
    const manager = new context.XMLHttpRequestManager();
    const result = await new Promise(resolve => manager.runRequest(
      'https://example.com/gateway.xml', {},
      (_ctx, _doc, text) => resolve({ text }),
      (_ctx, error) => assert.fail(error),
      5, false
    ));
    assert.equal(result.text, '<rss/>');
    assert.equal(requests.length, 2);
    assert.match(requests[1].url, /api\.allorigins\.win/);
  });
}

test('a failed refresh leaves the existing Feed data object untouched', () => {
  const context = loadScript('feed.js', { window: {} });
  const feed = Object.create(context.Feed.prototype);
  const oldData = { itemGuids: ['old'], itemsByGuid: { old: { guid: 'old', title: 'Keep me' } } };
  let populated = false;
  Object.assign(feed, {
    _requestGeneration: 1,
    data: oldData,
    setError: function (message) { this.error = message; },
    endUpdate: function () { this.updating = false; },
    populate: function () { populated = true; }
  });
  feed.handleUpdate({ requestGeneration: 1, error: 'HTTP 522' });
  assert.equal(feed.data, oldData);
  assert.equal(feed.data.itemsByGuid.old.title, 'Keep me');
  assert.equal(populated, false);
});

test('a failed retry is appended behind other queued feeds instead of blocking them', async () => {
  const order = [];
  let count = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open(_method, url) { this.url = url; }
    send() {
      const current = this;
      count++;
      order.push(current.url);
      queueMicrotask(() => {
        if (count === 1) {
          current.status = 0;
          current.onerror();
        } else {
          current.status = 200;
          current.responseText = '<rss/>';
          current.onload();
        }
        current.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(1);
  const done = () => {};
  const fail = (_ctx, error) => assert.fail(error);
  manager.runRequest('https://example.com/slow.xml', {}, done, fail, 5, false);
  manager.runRequest('https://example.com/normal.xml', {}, done, fail, 5, false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(order.length, 3);
  assert.match(order[0], /slow\.xml/);
  assert.match(order[1], /normal\.xml/);
  assert.match(order[2], /api\.allorigins\.win/);
});


test('feed worker forwards Retry-After metadata to Feed without mutating stored items', () => {
  const context = loadScript('feedWorker.js', { window: {} });
  let received;
  const data = {
    response: { feed: {} },
    retryAfterMs: 120000,
    requestGeneration: 4,
    testing: { feed: { handleUpdate: response => { received = response; } } }
  };
  context.endUpdate(data, false);
  assert.equal(received.retryAfterMs, 120000);
  assert.equal(received.requestGeneration, 4);
});


test('Feed retry schedule never retries before the server Retry-After deadline', () => {
  const context = loadScript('feed.js', { window: {} });
  const feed = Object.create(context.Feed.prototype);
  Object.assign(feed, {
    _requestGeneration: 2,
    updating: true,
    error: undefined,
    setError: function (message) { this.error = message; },
    setExpireTime: function () { this.expire = new Date(this.updated.getTime() + 60000); }
  });
  feed.handleUpdate({ requestGeneration: 2, error: 'HTTP 429', retryAfterMs: 120000 });
  assert.ok(feed.expire.getTime() - feed.updated.getTime() >= 120000);
  assert.equal(feed._retryAfterMs, 0);
});


test('a requeued feed is terminated when its original total request budget expires', async () => {
  let now = 1000000;
  class TestDate extends Date { static now() { return now; } }
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {}
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR, Date: TestDate });
  const manager = new context.XMLHttpRequestManager();
  let failure = '';
  manager.runRequest('https://example.com/budget.xml', {}, () => assert.fail(), (_ctx, error) => { failure = error; }, 5, false);
  const pending = manager.inFlight.get('https://example.com/budget.xml');
  assert.ok(pending.totalBudgetMs >= 15000);
  pending.startedAt = now - pending.totalBudgetMs;
  manager.retryQueue.push(pending);
  manager._requestFinished();
  assert.match(failure, /total request budget exhausted/);
  assert.equal(manager.inFlight.size, 0);
});


test('100 concurrent feeds drain through the configured request limit without duplicate callbacks', async () => {
  let active = 0;
  let peak = 0;
  let completed = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {
      active++;
      peak = Math.max(peak, active);
      queueMicrotask(() => {
        active--;
        this.status = 200;
        this.responseText = '<rss/>';
        this.onload();
        this.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(4);
  const tasks = Array.from({ length: 100 }, (_, index) => new Promise((resolve, reject) => {
    manager.runRequest(
      'https://example.com/feed-' + index + '.xml',
      { index },
      () => { completed++; resolve(); },
      (_ctx, error) => reject(new Error(error)),
      5,
      false
    );
  }));
  await Promise.all(tasks);
  assert.equal(completed, 100);
  assert.ok(peak <= 4, 'peak active transport count must respect maxRunning');
  assert.equal(manager.activeRequests, 0);
  assert.equal(manager.requestQueue.length, 0);
  assert.equal(manager.retryQueue.length, 0);
  assert.equal(manager.inFlight.size, 0);
});


test('raising the concurrency limit during a refresh immediately fills every newly available slot', () => {
  let started = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() { started++; }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(1);
  const done = () => {};
  const fail = (_ctx, error) => assert.fail(error);
  for (let i = 0; i < 4; i++) {
    manager.runRequest('https://example.com/dynamic-' + i + '.xml', {}, done, fail, 5, false);
  }
  assert.equal(started, 1);
  assert.equal(manager.requestQueue.length, 3);

  manager.setMaxRunning(3);

  assert.equal(started, 3);
  assert.equal(manager.activeRequests, 3);
  assert.equal(manager.requestQueue.length, 1);
});

test('queue pump keeps filling slots after a synchronous transport setup failure', () => {
  let attempts = 0;
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() { attempts++; throw new Error('synthetic setup failure'); }
    send() {}
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(3);
  let failures = 0;
  for (let i = 0; i < 5; i++) {
    manager.runRequest(
      'https://example.com/setup-' + i + '.xml',
      {},
      () => assert.fail('request should not succeed'),
      () => { failures++; },
      5,
      false
    );
  }
  assert.equal(attempts, 10);
  assert.equal(failures, 5);
  assert.equal(manager.activeRequests, 0);
  assert.equal(manager.requestQueue.length, 0);
  assert.equal(manager.retryQueue.length, 0);
  assert.equal(manager.inFlight.size, 0);
});


test('feed duration history is recorded for coalesced subscribers and used for future scheduling', async () => {
  class FakeXHR {
    constructor() { this.listeners = {}; this.status = 200; this.responseText = '<rss/>'; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {
      queueMicrotask(() => {
        this.onload();
        this.listeners.loadend();
      });
    }
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  const firstFeed = {};
  const secondFeed = {};
  const results = [];
  const done = ctx => { results.push(ctx.testing.feed); };
  const fail = (_ctx, error) => assert.fail(error);
  const url = 'https://example.com/shared-duration.xml';

  manager.runRequest(url, { testing: { feed: firstFeed } }, done, fail, 5, false);
  manager.runRequest(url, { testing: { feed: secondFeed } }, done, fail, 5, false);
  const request = manager.inFlight.get(url);
  request.startedAt = Date.now() - 250;

  await new Promise(resolve => setImmediate(resolve));

  assert.equal(results.length, 2);
  assert.ok(firstFeed._avgRequestDurationMs >= 200);
  assert.ok(secondFeed._avgRequestDurationMs >= 200);
});

test('historical duration scheduling starts slow feeds first and keeps stable order for ties', () => {
  const context = loadScript('feed.js', { window: {} });
  const fast = { name: 'fast', _avgRequestDurationMs: 100 };
  const slowA = { name: 'slow-a', _avgRequestDurationMs: 900 };
  const unknown = { name: 'unknown' };
  const slowB = { name: 'slow-b', _avgRequestDurationMs: 900 };

  const ordered = context.prioritizeFeedsByHistoricalDuration([fast, unknown, slowA, slowB]);

  assert.deepEqual(Array.from(ordered, feed => feed.name), ['slow-a', 'slow-b', 'fast', 'unknown']);
});


test('weighted manual refresh priorities sort slow feeds ahead of normal queue entries', () => {
  class FakeXHR {
    constructor() { this.listeners = {}; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    open() {}
    send() {}
  }
  const context = loadScript('xmlhttp.js', { XMLHttpRequest: FakeXHR });
  const manager = new context.XMLHttpRequestManager();
  manager.setMaxRunning(1);
  const done = () => {};
  const fail = (_ctx, error) => assert.fail(error);

  manager.runRequest('https://example.com/blocker.xml', {}, done, fail, 5, false);
  manager.runRequest('https://example.com/fast.xml', {}, done, fail, 5, false, 100);
  manager.runRequest('https://example.com/slow.xml', {}, done, fail, 5, false, 900);
  manager.runRequest('https://example.com/medium.xml', {}, done, fail, 5, false, 400);
  manager.runRequest('https://example.com/normal.xml', {}, done, fail, 5, false, 0);

  assert.deepEqual(
    Array.from(manager.requestQueue, item => item.url),
    [
      'https://example.com/slow.xml',
      'https://example.com/medium.xml',
      'https://example.com/fast.xml',
      'https://example.com/normal.xml'
    ]
  );
});


test('benchmark queue wait is split at the active refresh-cycle boundary', () => {
  let now = 100000;
  let perfNow = 1000;
  class FakeDate extends Date {
    static now() { return now; }
  }
  const performance = { now: () => perfNow, memory: null };
  const window = {
    performance,
    localStorage: { getItem: key => key === 'RSSLL_BENCHMARK' ? '1' : null }
  };
  const context = loadScript('benchmarks/edge/extension-probe.js', {
    window,
    performance,
    Date: FakeDate
  });
  const url = 'https://example.com/prequeued.xml';
  context.window.RSSLLBench.beginCycle([{ url, name: 'prequeued' }]);

  now = 105000;
  perfNow = 6000;
  context.window.RSSLLBench.requestStarted(url, {
    queue_wait_ms: 35000,
    queued_at_epoch_ms: 70000,
    retry_queue_wait_ms: 0,
    active_requests: 1,
    normal_queue_depth: 0,
    retry_queue_depth: 0,
    retry: false
  });
  context.window.RSSLLBench.completeFeed(url);
  const report = JSON.parse(context.window.RSSLLBench.export())[0];
  const feed = report.feeds[0];

  assert.equal(report.elapsed_ms, 5000);
  assert.equal(feed.queue_wait_ms, 5000);
  assert.equal(feed.queue_wait_total_ms, 35000);
  assert.equal(feed.preexisting_queue_wait_ms, 30000);
  assert.ok(feed.queue_wait_ms <= report.elapsed_ms);
});


test('retry queue preserves historical-duration priority with stable FIFO ties', () => {
  const context = loadScript('xmlhttp.js', {});
  const manager = new context.XMLHttpRequestManager();
  const fast = { url: 'fast', priorityScore: 100 };
  const slowA = { url: 'slow-a', priorityScore: 900 };
  const medium = { url: 'medium', priorityScore: 400 };
  const slowB = { url: 'slow-b', priorityScore: 900 };

  manager._enqueueRetryRequest(fast);
  manager._enqueueRetryRequest(slowA);
  manager._enqueueRetryRequest(medium);
  manager._enqueueRetryRequest(slowB);

  assert.deepEqual(
    Array.from(manager.retryQueue, item => item.url),
    ['slow-a', 'slow-b', 'medium', 'fast']
  );
});
