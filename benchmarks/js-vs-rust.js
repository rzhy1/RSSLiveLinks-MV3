'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const BASE = 'a4ba8ec927b49dec095ca4e94e97f08603c55413';
const wasmPath = path.join(ROOT, 'rust/target/node-bindings/rssll_wasm.js');
if (!fs.existsSync(wasmPath)) throw new Error('Missing compiled Node WASM bindings: ' + wasmPath);
const wasm = require(wasmPath);

function gitShow(file) {
  return execFileSync('git', ['show', BASE + ':' + file], { cwd: ROOT, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
}
function loadLegacy() {
  const context = { console, Date, URL, Set, Math, JSON, parseInt, isNaN };
  vm.createContext(context);
  for (const [name, source] of [['utilities.js', gitShow('utilities.js')], ['feedWorker.js', gitShow('feedWorker.js')]]) {
    vm.runInContext(source, context, { filename: name });
  }
  return context;
}
const legacy = loadLegacy();

function makeItems(count, descriptionLength) {
  const body = 'x'.repeat(descriptionLength);
  return Array.from({ length: count }, (_, i) => ({
    guid: 'https://bench.example/item/' + i,
    title: 'Benchmark article ' + i,
    url: 'https://bench.example/item/' + i,
    description: body + i,
    pubDate: '2026-12-14T12:00:00.000Z',
    author: 'Benchmark',
    categories: ['news', 'benchmark']
  }));
}
function makeData(items) {
  const byGuid = Object.create(null);
  for (const item of items) byGuid[item.guid] = { ...item };
  return {
    feed: { updateCycleId: 7, itemGuids: items.map(x => x.guid), itemsByGuid: byGuid, deletedItems: [] },
    response: { feed: { updateCycleId: 7, itemGuids: [], itemsByGuid: {}, deletedItems: [], stats: {} } }
  };
}
function percentile(values, p) {
  const sorted = [...values].sort((a,b) => a-b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}
function measure(fn, rounds) {
  for (let i=0;i<3;i++) fn();
  const values = [];
  if (global.gc) global.gc();
  const before = process.memoryUsage();
  for (let i=0;i<rounds;i++) {
    const t = performance.now();
    fn();
    values.push(performance.now()-t);
  }
  if (global.gc) global.gc();
  const after = process.memoryUsage();
  return {
    p50_ms: +percentile(values, .50).toFixed(3),
    p95_ms: +percentile(values, .95).toFixed(3),
    mean_ms: +(values.reduce((a,b)=>a+b,0)/values.length).toFixed(3),
    heap_delta_kb: Math.round((after.heapUsed-before.heapUsed)/1024),
    rss_delta_kb: Math.round((after.rss-before.rss)/1024),
    rounds
  };
}
function runDiff(size, descLen) {
  const oldItems = makeItems(size, descLen);
  const newItems = oldItems.map((item, i) => {
    if (i % 20 === 0) return { ...item, title: item.title + ' updated', description: item.description + ' changed' };
    return { ...item };
  });
  const rounds = size >= 10000 ? 12 : size >= 5000 ? 20 : 35;
  const js = measure(() => {
    const data = makeData(oldItems);
    legacy.processItems(data, newItems.map(x => ({ ...x })));
  }, rounds);
  const rust = measure(() => {
    // Include the complete JS-to-WASM boundary cost on every iteration.
    const guidsJson = JSON.stringify(oldItems.map(x => x.guid));
    const oldMapJson = JSON.stringify(Object.fromEntries(oldItems.map(x => [x.guid, x])));
    const newItemsJson = JSON.stringify(newItems);
    const output = wasm.diff_items_json(guidsJson, oldMapJson, newItemsJson, 7);
    JSON.parse(output);
  }, rounds);
  return { items: size, description_chars: descLen, js, rust_wasm_bridge: rust, rust_over_js_p50: +(rust.p50_ms/js.p50_ms).toFixed(2) };
}

const results = {
  benchmark: 'RSS Live Links JS vs Rust/WASM item diff',
  baseline_commit: BASE,
  rust_commit: execFileSync('git', ['rev-parse', 'HEAD'], {cwd:ROOT, encoding:'utf8'}).trim(),
  runtime: { node: process.version, platform: process.platform, arch: process.arch, gc_exposed: !!global.gc },
  note: 'Diff benchmark includes JSON serialization/deserialization at the WASM boundary; JS baseline measures native object processing. It excludes network, browser DOM, storage and UI.',
  cases: [
    runDiff(100, 256),
    runDiff(1000, 512),
    runDiff(5000, 1024),
    runDiff(10000, 4096)
  ]
};
console.log(JSON.stringify(results, null, 2));
