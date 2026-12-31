'use strict';

const { performance } = require('node:perf_hooks');

const baseline = require('../rust/target/node-bindings-baseline/rssll_wasm.js');
const optimized = require('../rust/target/node-bindings/rssll_wasm.js');

const itemCount = 500;
const description = 'WASM parser benchmark payload '.repeat(16);
const items = Array.from({ length: itemCount }, (_, index) => (
  '<item>' +
    '<guid>benchmark-' + index + '</guid>' +
    '<title>Benchmark item ' + index + '</title>' +
    '<link>https://example.com/posts/' + index + '</link>' +
    '<description>' + description + '</description>' +
    '<pubDate>Tue, 31 Dec 2026 00:00:00 GMT</pubDate>' +
  '</item>'
)).join('');
const xml = '<rss version="2.0"><channel>' +
  '<title>WASM parser benchmark</title>' +
  '<link>https://example.com/</link>' +
  items +
  '</channel></rss>';
const feedUrl = 'https://example.com/feed.xml';

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function measure(fn, warmupCalls, callsPerSample, sampleCount) {
  for (let i = 0; i < warmupCalls; i++) fn();

  const samples = [];
  for (let sample = 0; sample < sampleCount; sample++) {
    const start = performance.now();
    for (let call = 0; call < callsPerSample; call++) fn();
    samples.push((performance.now() - start) / callsPerSample);
  }
  return median(samples);
}

function benchmark(module) {
  let lastHash = '';
  let lastParsed = '';
  const hashMs = measure(() => {
    lastHash = module.source_hash(xml);
  }, 2, 100, 7);
  const parseMs = measure(() => {
    lastParsed = module.parse_feed_json(xml, feedUrl, null);
  }, 2, 4, 7);

  if (!lastHash || typeof lastParsed !== 'string' || !lastParsed.length) {
    throw new Error('WASM benchmark did not produce valid results');
  }
  return { hashMs, parseMs };
}

function percentChange(baselineValue, optimizedValue) {
  return ((optimizedValue - baselineValue) / baselineValue) * 100;
}

const baselineResult = benchmark(baseline);
const optimizedResult = benchmark(optimized);
const hashChange = percentChange(baselineResult.hashMs, optimizedResult.hashMs);
const parseChange = percentChange(baselineResult.parseMs, optimizedResult.parseMs);

console.log('### Baseline versus Binaryen-optimized WASM benchmark');
console.log();
console.log('- Input: ' + itemCount + ' RSS items, ' + Buffer.byteLength(xml) + ' UTF-8 bytes');
console.log('- Method: 2 warmups, 7 median samples; hash uses 100 calls/sample, parsing uses 4 calls/sample');
console.log();
console.log('| Operation | Baseline median | Optimized median | Change |');
console.log('|---|---:|---:|---:|');
console.log('| `source_hash` | ' + baselineResult.hashMs.toFixed(3) + ' ms | ' + optimizedResult.hashMs.toFixed(3) + ' ms | ' + (hashChange >= 0 ? '+' : '') + hashChange.toFixed(1) + '% |');
console.log('| `parse_feed_json` | ' + baselineResult.parseMs.toFixed(3) + ' ms | ' + optimizedResult.parseMs.toFixed(3) + ' ms | ' + (parseChange >= 0 ? '+' : '') + parseChange.toFixed(1) + '% |');
console.log();
console.log('Positive change means the optimized build took longer; this benchmark is informational and does not gate CI.');
