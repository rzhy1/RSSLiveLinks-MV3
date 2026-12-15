const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function loadCore() {
  const context = {
    console,
    Date,
    URL,
    Set,
    Math,
    JSON,
    parseInt,
    isNaN
  };
  vm.createContext(context);
  for (const file of ['utilities.js', 'feedWorker.js']) {
    vm.runInContext(
      fs.readFileSync(path.join(root, file), 'utf8'),
      context,
      { filename: file }
    );
  }
  return context;
}


function loadFeedModel() {
  const window = {
    RSSLLRust: {
      count_seen_states_json() {
        throw new Error('WASM counter should not be used for visible-item state');
      },
      trim_feed_items_json() {
        throw new Error('WASM retention should not serialize the full item map');
      }
    }
  };
  const context = {
    console,
    Date,
    URL,
    Set,
    Math,
    JSON,
    parseInt,
    isNaN,
    window,
    setTimeout
  };
  vm.createContext(context);
  for (const file of ['utilities.js', 'feed.js']) {
    vm.runInContext(
      fs.readFileSync(path.join(root, file), 'utf8'),
      context,
      { filename: file }
    );
  }
  return context;
}

function makeData(oldItems = []) {
  const itemsByGuid = Object.fromEntries(oldItems.map(item => [item.guid, item]));
  return {
    feed: {
      updateCycleId: 7,
      itemGuids: oldItems.map(item => item.guid),
      itemsByGuid,
      deletedItems: []
    },
    response: {
      feed: {
        updateCycleId: 7,
        itemGuids: [],
        itemsByGuid: {},
        deletedItems: []
      }
    }
  };
}

test('fallback source hash is deterministic and explicitly names its non-cryptographic format', () => {
  const core = loadCore();
  const first = core.sha256Sync('<rss><channel/></rss>');
  const second = core.sha256Sync('<rss><channel/></rss>');

  assert.equal(first, second);
  assert.match(first, /^sync_[0-9a-f]+_\d+$/);
  assert.notEqual(first, core.sha256Sync('<rss><channel><title>x</title></channel></rss>'));
  assert.equal(core.sha256Sync('你好'), 'sync_9f61d_2');
  assert.equal(core.sha256Sync('😀'), 'sync_1b0d63_2');
  assert.equal(core.sha256Sync('A😀B'), 'sync_3642b5e_4');
});


test('content fingerprint matches the Rust UTF-16 FNV-1a vector', () => {
  const core = loadCore();
  const item = {
    guid: 'x',
    title: '😀',
    url: 'https://example.com/🦀',
    description: '正文'
  };
  assert.equal(core.contentFingerprint(item), '2c08e101');
});

test('item diff assigns deterministic fingerprint suffixes to duplicate GUID entries', () => {
  const core = loadCore();
  const data = makeData([{ guid: 'old', title: 'Old', url: '', description: '' }]);
  const first = { guid: 'shared', title: 'A', url: 'https://example.com/a', description: 'one' };
  const second = { guid: 'shared', title: 'B', url: 'https://example.com/b', description: 'two' };
  const exactDuplicate = { ...second };

  const changed = core.processItems(data, [first, second, exactDuplicate]);
  const result = data.response.feed;

  assert.equal(changed, true);
  assert.equal(result.updateCycleId, 8);
  assert.equal(result.stats.additions, 2);
  assert.equal(result.stats.deletions, 1);
  assert.deepEqual(Array.from(result.itemGuids), [
    'shared',
    'shared#' + core.contentFingerprint(second)
  ]);
  assert.deepEqual(Array.from(result.deletedItems), ['old']);
});


test('item diff stays in JavaScript and never serializes full feed state through WASM', () => {
  const core = loadCore();
  let wasmCalls = 0;
  core.window = {
    RSSLLRust: {
      diff_items_json: () => {
        wasmCalls++;
        throw new Error('WASM diff must not be called');
      }
    }
  };
  const data = makeData([{ guid: 'old', title: 'Old', url: '', description: '' }]);
  const changed = core.processItems(data, [{
    guid: 'new',
    title: 'New',
    url: 'https://example.com/new',
    description: '',
    pubDate: new Date('2025-12-01T10:00:00.000Z')
  }]);
  assert.equal(changed, true);
  assert.equal(wasmCalls, 0);
  assert.deepEqual(Array.from(data.response.feed.itemGuids), ['new']);
  assert.equal(data.response.feed.stats.additions, 1);
  assert.equal(data.response.feed.stats.deletions, 1);
  assert.ok(data.response.feed.itemsByGuid.new.pubDate instanceof Date);
});

test('unchanged items with a changed source hash are reported as metadata-only changes', () => {
  const core = loadCore();
  const existing = {
    guid: 'item-1',
    title: 'Same title',
    url: 'https://example.com/post',
    description: 'Same body'
  };
  const data = makeData([existing]);

  const changed = core.processItems(data, [{ ...existing }]);

  assert.equal(changed, false);
  assert.equal(data.response.metadataChanged, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(data.response.feed.stats)),
    { additions: 0, deletions: 0, moves: 0, mods: 0 }
  );
});

test('changed item content is counted as a modification, not a new item', () => {
  const core = loadCore();
  const existing = {
    guid: 'stable-id',
    title: 'Before',
    url: 'https://example.com/post',
    description: 'Old body'
  };
  const data = makeData([existing]);

  const changed = core.processItems(data, [{
    ...existing,
    title: 'After',
    description: 'New body'
  }]);

  assert.equal(changed, true);
  assert.equal(data.response.feed.stats.additions, 0);
  assert.equal(data.response.feed.stats.deletions, 0);
  assert.equal(data.response.feed.stats.mods, 1);
  assert.equal(data.response.feed.itemsByGuid['stable-id'].modified, true);
});


test('item diff drops repeated copies of the first item sharing a GUID', () => {
  const core = loadCore();
  const first = { guid: 'shared', title: 'A', url: '/a', description: 'one' };
  const second = { guid: 'shared', title: 'B', url: '/b', description: 'two' };
  const data = makeData([]);

  core.processItems(data, [first, second, { ...first }, { ...second }]);

  assert.deepEqual(Array.from(data.response.feed.itemGuids), [
    'shared',
    'shared#' + core.contentFingerprint(second)
  ]);
  assert.equal(data.response.feed.stats.additions, 2);
});


test('Feed unread counters only include the currently displayed item limit', () => {
  const core = loadFeedModel();
  const feed = Object.create(core.Feed.prototype);
  feed.ownerWindow = core.window;
  feed.maxItems = 3;
  feed.itemsSize = 8;
  feed.data = {
    itemGuids: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    itemsByGuid: {}
  };
  feed._seenStates = {
    a: 2, b: 2, c: 2,
    d: 0, e: 0, f: 0, g: 0, h: 0
  };
  feed._unseenCount = 5;
  feed._unreadCount = 5;

  feed._setState();

  assert.equal(feed.getUnreadCount(), 0);
  assert.equal(feed.getUnseenCount(), 0);
});

test('Feed item retention avoids serializing the full map through WASM when no trim is needed', () => {
  const core = loadFeedModel();
  const feed = Object.create(core.Feed.prototype);
  feed.maxItems = 3;
  feed.itemsSize = 3;
  feed.data = {
    itemGuids: ['a', 'b', 'c'],
    itemsByGuid: { a: { guid: 'a' }, b: { guid: 'b' }, c: { guid: 'c' } }
  };

  assert.doesNotThrow(() => feed._trimStoredItems());
  assert.deepEqual(Array.from(feed.data.itemGuids), ['a', 'b', 'c']);
});


test('Feed retention keeps only the configured two-page window and matching item map', () => {
  const core = loadFeedModel();
  const feed = Object.create(core.Feed.prototype);
  const guids = ['a', 'b', 'c', 'd', 'e'];
  const itemsByGuid = Object.fromEntries(guids.map(guid => [guid, { guid, body: 'x'.repeat(128) }]));
  feed.maxItems = 2;
  feed.itemsSize = guids.length;
  feed.data = { itemGuids: guids.slice(), itemsByGuid };

  feed._trimStoredItems();

  assert.deepEqual(Array.from(feed.data.itemGuids), ['a', 'b', 'c', 'd']);
  assert.deepEqual(Object.keys(feed.data.itemsByGuid).sort(), ['a', 'b', 'c', 'd']);
  assert.equal(feed.itemsSize, 4);
  assert.equal(itemsByGuid.e.guid, 'e');
});


test('Rust parser empty result retries legacy parsing before changing feed state', () => {
  const context = loadCore();
  let legacyCalls = 0;
  context.handleResponseLegacy = function() { legacyCalls++; };
  context.hasContentChanged = function() { throw new Error('hash must not be changed before fallback'); };
  const data = { url: 'https://example.com/feed.xml', feed: {}, response: { feed: {} } };
  context.handleResponseWithRust(data, '<rss><channel><item/></channel></rss>', {
    parse_feed_json() { return JSON.stringify({ metadata: {}, items: [] }); },
    detect_content_format_wasm() { return 'rss'; }
  });
  assert.equal(legacyCalls, 1);
});
