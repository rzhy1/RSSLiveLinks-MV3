const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadScript(file, globals = {}) {
  return loadScripts([file], globals);
}

function loadScripts(files, globals = {}) {
  const context = {
    console,
    Date,
    setTimeout,
    clearTimeout,
    ...globals
  };
  vm.createContext(context);
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  return context;
}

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

  const context = loadScripts(['utilities.js', 'xmlhttp.js'], { XMLHttpRequest: FakeXHR });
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

test('feed URL sanitizing strips wrapping quotes, decodes &amp; and keeps keys out of logs', () => {
  const context = loadScripts(['utilities.js', 'xmlhttp.js'], { URL });
  const apiUrl = 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=UU123&key=AIzaSecret';

  // 整条地址被引号包住时也必须清洗成功
  assert.equal(context.sanitizeFeedUrl('"' + apiUrl + '"'), apiUrl);
  assert.equal(context.sanitizeFeedUrl('  ' + apiUrl + '  '), apiUrl);
  // 从网页复制来的 HTML 转义 &amp; 必须还原，否则参数全部错位
  assert.equal(
    context.sanitizeFeedUrl('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&amp;playlistId=UU123&amp;key=AIzaSecret'),
    apiUrl
  );
  // 日志与错误信息里的 Key 一律脱敏
  assert.equal(context.redactSecrets(apiUrl), 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=UU123&key=***');
  assert.equal(context.redactSecrets('{"error":"bad key=AIzaSecret"}'), '{"error":"bad key=***"}');
  // 其它常见敏感参数同样脱敏，但不能误伤普通参数（monkey、publickey 等）
  assert.equal(context.redactSecrets('x?client_secret=s1&password=p&signature=g&access_token=t'),
    'x?client_secret=***&password=***&signature=***&access_token=***');
  assert.equal(context.redactSecrets('x?monkey=1&publickey=2&playlistId=UU123'), 'x?monkey=1&publickey=2&playlistId=UU123');
});

test('Google API URLs never fall back to third-party CORS proxies', () => {
  const context = loadScripts(['utilities.js', 'xmlhttp.js'], { URL });
  const apiUrl = 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=UU123&key=AIzaSecret';

  assert.equal(context.isGoogleApiUrl(apiUrl), true);
  assert.equal(context.isGoogleApiUrl('https://www.youtube.com/feeds/videos.xml?channel_id=UC1'), false);
  // allorigins.win 是第三方代理（索引 1），对 Google API 必须禁用
  assert.equal(context.isProxyAllowed(1, apiUrl), false);
  assert.equal(context.isProxyAllowed(1, 'https://github.com/curl/curl/releases.atom'), true);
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
