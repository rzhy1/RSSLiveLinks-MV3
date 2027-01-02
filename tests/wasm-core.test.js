const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const wasm = require('../rust/target/node-bindings/rssll_wasm.js');
const fixtures = path.join(__dirname, 'fixtures');

function fixture(name) {
  return fs.readFileSync(path.join(fixtures, name), 'utf8');
}

test('WASM source hash preserves persisted JavaScript hash values', () => {
  assert.equal(wasm.source_hash('你好'), 'sync_9f61d_2');
  assert.equal(wasm.source_hash('😀'), 'sync_1b0d63_2');
  assert.equal(wasm.source_hash('<rss><channel/></rss>'), 'sync_6a5ab683_21');
});

test('WASM parser handles RSS 2.0, Atom 1.0 and JSON Feed fixtures', () => {
  const rss = JSON.parse(wasm.parse_feed_json(fixture('rss20.xml'), 'https://example.com/feed.xml', null));
  assert.equal(rss.metadata.feedTitle, 'RSS 2.0 fixture');
  assert.equal(rss.items[0].url, 'https://example.com/posts/one');
  assert.match(rss.items[0].description, /& and <markup>/);

  const rdf = JSON.parse(wasm.parse_feed_json(fixture('rss10.rdf'), 'https://example.com/rss10.rdf', null));
  assert.equal(rdf.metadata.feedTitle, 'RSS 1.0 fixture');
  assert.equal(rdf.metadata.faviconUrl, 'https://example.com/icon.png');
  assert.equal(rdf.items[0].guid, 'https://example.com/posts/rdf');

  const atom = JSON.parse(wasm.parse_feed_json(fixture('atom10.xml'), 'https://example.com/atom.xml', null));
  assert.equal(atom.metadata.moreStories, 'https://example.com/');
  assert.equal(atom.items[0].url, 'https://example.com/posts/atom');

  const json = JSON.parse(wasm.parse_feed_json(fixture('jsonfeed.json'), 'https://example.com/feed.json', null));
  assert.equal(json.metadata.feedTitle, 'JSON Feed fixture');
  assert.equal(json.items[0].guid, 'json-item-1');
  assert.equal(json.items[0].description, 'JSON Feed body');

  const titleFallback = JSON.parse(wasm.parse_feed_json(
    '<rss><channel><title></title><item><guid>empty</guid><title></title></item></channel></rss>',
    'https://example.com/feed.xml',
    null
  ));
  assert.equal(titleFallback.metadata.feedTitle, 'Unknown Feed');
  assert.equal(titleFallback.items[0].title, 'Unknown title');
});

test('WASM parser normalizes YouTube Data API playlistItems responses', () => {
  const source = JSON.stringify({
    kind: 'youtube#playlistItemListResponse',
    items: [{
      kind: 'youtube#playlistItem',
      snippet: {
        title: 'Example video',
        description: 'Video description',
        publishedAt: '2026-12-31T12:00:00Z',
        channelTitle: 'Example channel',
        resourceId: { kind: 'youtube#video', videoId: 'abc123' }
      }
    }]
  });
  const parsed = JSON.parse(wasm.parse_feed_json(
    source,
    'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&playlistId=UU123&maxResults=5&key=not-logged',
    null
  ));
  assert.equal(parsed.metadata.feedTitle, 'YouTube - Example channel');
  assert.equal(parsed.metadata.moreStories, 'https://www.youtube.com/playlist?list=UU123');
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].guid, 'youtube:video:abc123');
  assert.equal(parsed.items[0].url, 'https://www.youtube.com/watch?v=abc123');
  assert.equal(parsed.items[0].title, 'Example video');
  assert.equal(parsed.items[0].description, 'Video description');
  assert.equal(parsed.items[0].pubDate, '2026-12-31T12:00:00Z');
  assert.equal(wasm.detect_content_format_wasm(source), 'youtube-api');
});

test('WASM parser handles contentDetails-only playlistItems responses', () => {
  const source = JSON.stringify({
    kind: 'youtube#playlistItemListResponse',
    items: [
      { kind: 'youtube#playlistItem', contentDetails: { videoId: 'cd001', videoPublishedAt: '2026-12-30T08:00:00Z' } },
      { kind: 'youtube#playlistItem', snippet: { title: 'Item without any videoId' } },
      { kind: 'youtube#playlistItem', contentDetails: { videoId: '' }, snippet: { title: 'From snippet', resourceId: { kind: 'youtube#video', videoId: 'snip002' } } }
    ]
  });
  const parsed = JSON.parse(wasm.parse_feed_json(
    source,
    'https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=UU999&key=redacted',
    null
  ));
  // 没有 videoId 的条目必须被丢弃，不能变成空链接条目
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].guid, 'youtube:video:cd001');
  assert.equal(parsed.items[0].url, 'https://www.youtube.com/watch?v=cd001');
  assert.equal(parsed.items[0].title, 'Untitled YouTube video');
  assert.equal(parsed.items[0].description, '');
  assert.equal(parsed.items[0].pubDate, '2026-12-30T08:00:00Z');
  assert.equal(parsed.items[1].guid, 'youtube:video:snip002');
  assert.equal(parsed.items[1].title, 'From snippet');
  // 没有 snippet.channelTitle 时退回通用标题，但主页链接仍保留 playlistId
  assert.equal(parsed.metadata.feedTitle, 'YouTube playlist');
  assert.equal(parsed.metadata.moreStories, 'https://www.youtube.com/playlist?list=UU999');
});

test('WASM item diff preserves stable keys and update statistics', () => {
  const oldItems = {
    keep: { guid: 'keep', title: 'Before', url: 'https://example.com/a', description: 'old' }
  };
  const incoming = [
    { guid: 'keep', title: 'After', url: 'https://example.com/a', description: 'new' },
    { guid: 'new', title: 'New', url: 'https://example.com/b', description: 'body' }
  ];
  const result = JSON.parse(wasm.diff_items_json(
    JSON.stringify(['keep', 'removed']),
    JSON.stringify(oldItems),
    JSON.stringify(incoming),
    11
  ));
  assert.equal(result.changed, true);
  assert.equal(result.updateCycleId, 12);
  assert.deepEqual(result.stats, { additions: 1, deletions: 1, moves: 0, mods: 1 });
  assert.deepEqual(result.itemGuids, ['keep', 'new']);
  assert.deepEqual(result.deletedItems, ['removed']);
});





test('WASM replacement config normalizer preserves imported settings and reset semantics', () => {
  const plan = JSON.parse(wasm.replace_config_plan_json(JSON.stringify({
    id: 'RSS Live Links',
    options: { subscriptions: [{ url: 'https://example.com/feed' }], maxItems: 25 }
  })));
  assert.equal(plan.options.maxItems, 25);
  assert.deepEqual(plan.options.groups, {});
  assert.equal(plan.hasSeenStates, false);
  assert.deepEqual(plan.seenStates, {});
});

test('WASM configuration merge plan preserves existing subscriptions and seen states', () => {
  const plan = JSON.parse(wasm.merge_config_plan_json(
    JSON.stringify({ subscriptions: [{ url: 'https://example.com/a' }] }),
    JSON.stringify({ 'https://example.com/a': { old: 2 } }),
    JSON.stringify({
      id: 'RSS Live Links',
      options: { subscriptions: [
        { url: 'https://example.com/a', name: 'duplicate' },
        { url: 'https://example.com/b', name: 'new' }
      ] },
      seenStates: {
        'https://example.com/a': { newer: 1 },
        'https://example.com/b': { item: 2 }
      }
    }),
    JSON.stringify(['https://example.com/a'])
  ));
  assert.equal(plan.mods, true);
  assert.equal(plan.seenStatesChanged, true);
  assert.deepEqual(
    plan.options.subscriptions.map(feed => feed.url),
    ['https://example.com/a', 'https://example.com/b']
  );
  assert.deepEqual(plan.seenStates['https://example.com/a'], { old: 2 });
  assert.deepEqual(plan.seenStates['https://example.com/b'], { item: 2 });
});

test('WASM discovery helpers classify content and normalize candidate URLs', () => {
  assert.equal(wasm.detect_content_format_wasm('<rss><channel/></rss>'), 'rss');
  assert.equal(wasm.detect_content_format_wasm('<html><body>page</body></html>'), 'unknown');
  assert.equal(wasm.detect_content_format_wasm('{"items":[]}'), 'json-feed');
  assert.equal(wasm.is_likely_feed_content_wasm('<rss><channel><item/></channel></rss>'), true);
  assert.equal(wasm.is_likely_feed_content_wasm('<html><body><item>not a feed</item></body></html>'), false);
  assert.equal(wasm.normalize_url_wasm('http://Example.COM/path/?q=1#fragment'), 'https://example.com/path?q=1');
});

test('WASM bookmark planner matches create/move/update/delete semantics', () => {
  const plan = JSON.parse(wasm.plan_bookmark_updates_json(
    JSON.stringify([
      { bookmarkId: 'a', moved: true, modified: true, title: 'A' },
      { bookmarkId: null, added: true, title: 'New' },
      { bookmarkId: 'gone', title: 'Missing' }
    ]),
    JSON.stringify([{ id: 'a', title: 'A old' }, { id: 'orphan', title: 'Orphan' }])
  ));
  assert.equal(plan.toDo, 5);
  assert.deepEqual(
    [plan.creates, plan.moves, plan.updates, plan.deletes],
    [2, 1, 1, 1]
  );
  assert.deepEqual(plan.actions.map(action => action.kind), [
    'move', 'update', 'create', 'create', 'delete'
  ]);
});


test('WASM retention keeps newest Feed items and unique deleted seen states', () => {
  const itemGuids = ['a', 'b', 'c', 'd', 'e'];
  const items = Object.fromEntries(itemGuids.map(guid => [guid, { guid }]));
  const trimmed = JSON.parse(wasm.trim_feed_items_json(
    JSON.stringify(itemGuids), JSON.stringify(items), 2
  ));
  assert.deepEqual(trimmed.itemGuids, ['a', 'b', 'c', 'd']);
  assert.equal(trimmed.itemsSize, 4);
  assert.equal(trimmed.trimmed, true);
  assert.equal(Object.hasOwn(trimmed.itemsByGuid, 'e'), false);

  const deleted = JSON.parse(wasm.trim_deleted_states_json(
    JSON.stringify(['a', 'a', 'b', 'missing', 'c']),
    JSON.stringify({ a: 1, b: 2, c: 1 }),
    3,
    2
  ));
  assert.deepEqual(deleted.deletedGuids, ['a', 'b']);
  assert.deepEqual(deleted.deletedStates, { a: 1, b: 2 });
  assert.equal(deleted.deletedCount, 2);
  assert.equal(deleted.trimmed, true);
  const unchanged = JSON.parse(wasm.trim_feed_items_json('["a"]', '{"a":{}}', -1));
  assert.equal(unchanged.trimmed, false);
  const added = JSON.parse(wasm.add_deleted_state_json(
    '["old"]', '{"old":1}', 1, 'new', 2
  ));
  assert.deepEqual(added.deletedGuids, ['new', 'old']);
  assert.equal(added.deletedCount, 2);
  const merged = JSON.parse(wasm.merge_seen_states_json(
    '{"gone":2,"same":1}', '{"same":2,"live":1}'
  ));
  assert.deepEqual(merged, { gone: 2, same: 2, live: 1 });
});


test('Feed adapter keeps visible-item counters and uses WASM for deleted-state helpers', () => {
  const vm = require('node:vm');
  const utilities = fs.readFileSync(path.join(__dirname, '..', 'utilities.js'), 'utf8');
  const feedSource = fs.readFileSync(path.join(__dirname, '..', 'feed.js'), 'utf8');
  const context = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    URL,
    parseInt,
    isNaN,
    setTimeout,
    clearTimeout,
    window: { RSSLLRust: wasm }
  };
  vm.createContext(context);
  vm.runInContext(utilities, context);
  vm.runInContext(feedSource, context);

  const feed = new context.Feed('Test', 'https://example.com/feed', 2, 60, 5, null);
  feed.data.itemGuids = ['a', 'b', 'c', 'd', 'e'];
  feed.data.itemsByGuid = Object.fromEntries(
    feed.data.itemGuids.map(guid => [guid, { guid, title: guid }])
  );
  feed.itemsSize = 5;
  feed._trimStoredItems();
  assert.deepEqual(JSON.parse(JSON.stringify(feed.data.itemGuids)), ['a', 'b', 'c', 'd']);
  assert.equal(feed.itemsSize, 4);

  feed._seenStates = { a: 0, b: 1, c: 2 };
  feed.data.itemGuids = ['a', 'b', 'c', 'd'];
  feed._setState();
  assert.equal(feed._unseenCount, 1);
  assert.equal(feed._unreadCount, 2);

  feed.setSeen('a');
  assert.equal(feed._seenStates.a, 1);
  assert.equal(feed._unseenCount, 0);
  feed.setRead('b');
  assert.equal(feed._seenStates.b, 2);
  assert.equal(feed._unreadCount, 1);
  feed.unsetRead('b');
  assert.equal(feed._seenStates.b, 1);
  assert.equal(feed._unreadCount, 2);

  feed.deletedSeenStates.addDeletedState('gone', 2);
  const merged = feed.getSeenStates();
  assert.equal(merged.gone, 2);
  assert.equal(merged.a, 1);
});

test('WASM Feed state helpers preserve seen/read counters and retry decisions', () => {
  const counts = JSON.parse(wasm.count_seen_states_json(
    JSON.stringify(['new', 'seen', 'read']),
    JSON.stringify({ seen: 1, read: 2 })
  ));
  assert.deepEqual(counts, { unseenCount: 1, unreadCount: 2 });

  const read = JSON.parse(wasm.seen_state_transition_json(0, 'setRead'));
  assert.deepEqual(read, { state: 2, unseenDelta: -1, unreadDelta: -1 });
  assert.equal(wasm.retry_delay_ms_wasm(3, 3600000), 240000);
  assert.equal(wasm.stale_request_threshold_ms_wasm(0), 150000);
  assert.equal(wasm.next_request_generation_wasm(9), 10);
});


test('WASM diff removes exact repeats of the first item with a shared GUID', () => {
  const first = { guid: 'shared', title: 'First', url: '/first', description: 'same' };
  const second = { guid: 'shared', title: 'Second', url: '/second', description: 'different' };
  const result = JSON.parse(wasm.diff_items_json(
    '[]',
    '{}',
    JSON.stringify([first, second, { ...first }, { ...second }]),
    0
  ));
  assert.equal(result.itemGuids[0], 'shared');
  assert.match(result.itemGuids[1], /^shared#[0-9a-f]+$/);
  assert.equal(result.stats.additions, 2);
  assert.equal(Object.keys(result.itemsByGuid).length, 2);
});
