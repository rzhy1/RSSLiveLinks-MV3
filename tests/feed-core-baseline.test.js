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


test('Rust item diff restores Date objects expected by the existing Feed UI', () => {
  const core = loadCore();
  core.window = {
    RSSLLRust: {
      diff_items_json: () => JSON.stringify({
        changed: true,
        metadataChanged: false,
        updateCycleId: 8,
        itemGuids: ['rust-item'],
        itemsByGuid: {
          'rust-item': {
            guid: 'rust-item',
            title: 'Rust item',
            description: '',
            pubDate: '2025-12-01T10:00:00.000Z'
          }
        },
        deletedItems: [],
        stats: { additions: 1, deletions: 0, moves: 0, mods: 0 }
      })
    }
  };
  const data = makeData();
  const changed = core.processItems(data, [{
    guid: 'rust-item',
    title: 'Rust item',
    description: '',
    pubDate: new Date('2025-12-01T10:00:00.000Z')
  }]);
  assert.equal(changed, true);
  assert.ok(data.response.feed.itemsByGuid['rust-item'].pubDate instanceof Date);
  assert.equal(
    data.response.feed.itemsByGuid['rust-item'].pubDate.toISOString(),
    '2025-12-01T10:00:00.000Z'
  );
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

test('unchanged Rust source hash skips Feed parsing and returns an unchanged update', () => {
  const core = loadCore();
  let parseCalls = 0;
  let updateResponse;
  const data = makeData();
  data.feed.txtHash = 'same-hash';
  data.testing = {
    feed: {
      handleUpdate(response) {
        updateResponse = response;
      }
    }
  };

  core.handleResponseWithRust(data, '<rss><channel><item/></channel></rss>', {
    source_hash() {
      return 'same-hash';
    },
    parse_feed_json() {
      parseCalls++;
      throw new Error('Parser must not run for an unchanged source');
    }
  });

  assert.equal(parseCalls, 0);
  assert.equal(updateResponse.changed, false);
  assert.equal(updateResponse.error, undefined);
});

test('changed Rust source hash is committed after successful parsing', () => {
  const core = loadCore();
  let updateResponse;
  const data = makeData();
  data.feed.txtHash = 'old-hash';
  data.testing = {
    feed: {
      handleUpdate(response) {
        updateResponse = response;
      }
    }
  };

  core.handleResponseWithRust(data, '<rss><channel><item/></channel></rss>', {
    source_hash() {
      return 'new-hash';
    },
    parse_feed_json() {
      return JSON.stringify({
        metadata: {
          feedTitle: 'Rust parsed feed',
          moreStories: 'https://example.com/',
          ttl: 30,
          pubDate: '2026-12-31T00:00:00.000Z'
        },
        items: [{
          guid: 'new-item',
          title: 'New item',
          url: 'https://example.com/new',
          description: 'Body',
          pubDate: '2026-12-31T00:00:00.000Z'
        }]
      });
    }
  });

  assert.equal(data.response.feed.txtHash, 'new-hash');
  assert.deepEqual(Array.from(data.response.feed.itemGuids), ['new-item']);
  assert.equal(updateResponse.changed, true);
  assert.equal(updateResponse.error, undefined);
});

test('Rust parser rejection falls back to the legacy JSON Feed parser', () => {
  const core = loadCore();
  const txt = JSON.stringify({
    version: 'https://jsonfeed.org/version/1',
    title: 'Legacy fallback feed',
    items: [{
      id: 'fallback-item',
      title: 'Fallback item',
      url: 'https://example.com/fallback',
      content_text: 'Fallback body'
    }]
  });
  const expectedHash = core.sha256Sync(txt);
  let updateResponse;
  const data = makeData();
  data.feed.txtHash = 'old-hash';
  data.testing = {
    feed: {
      handleUpdate(response) {
        updateResponse = response;
      }
    }
  };

  core.handleResponseWithRust(data, txt, {
    source_hash() {
      return expectedHash;
    },
    parse_feed_json() {
      throw new Error('Unsupported feed shape');
    }
  });

  assert.equal(data.response.feed.txtHash, expectedHash);
  assert.equal(data.response.feed.feedTitle, 'Legacy fallback feed');
  assert.deepEqual(Array.from(data.response.feed.itemGuids), ['fallback-item']);
  assert.equal(updateResponse.changed, true);
  assert.equal(updateResponse.error, undefined);
});

