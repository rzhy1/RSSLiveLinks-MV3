#!/usr/bin/env node
"use strict";

// Compare real Edge RSSLLBench exports from FIFO and LPT runs.
// Usage: node benchmarks/edge/analyze-scheduler-ab.mjs fifo.json lpt.json

const fs = require("node:fs");

function load(path, expectedMode) {
  const value = JSON.parse(fs.readFileSync(path, "utf8"));
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(path + " must contain a non-empty RSSLLBench export array");
  }
  value.forEach((run, index) => {
    if (run.scheduler_mode !== expectedMode) {
      throw new Error(path + " run " + (index + 1) + " is " + run.scheduler_mode +
        "; expected " + expectedMode + ". Check the Offscreen scheduler mode before exporting.");
    }
  });
  return value;
}

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  return +sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)].toFixed(2);
}

function summarize(runs) {
  const pick = fn => runs.map(fn).filter(Number.isFinite);
  const elapsed = pick(run => Number(run.elapsed_ms));
  const completionP90 = pick(run => Number(run.metrics && run.metrics.feed_completion_p90_ms));
  const queueP90 = pick(run => Number(run.metrics && run.metrics.queue_wait_p90_ms));
  const retryQueueP90 = pick(run => Number(run.metrics && run.metrics.retry_queue_wait_p90_ms));
  const slowest = pick(run => Number(run.metrics && run.metrics.slowest_feed_completion_ms));
  const failed = runs.reduce((sum, run) => sum + Number(run.metrics && run.metrics.failed_feeds || 0), 0);
  const feedCount = runs.reduce((sum, run) => sum + Number(run.feed_count || 0), 0);
  const attempts = runs.reduce((sum, run) => sum + Number(run.metrics && run.metrics.transport_attempts || 0), 0);
  const retryAttempts = runs.reduce((sum, run) => sum + Number(run.metrics && run.metrics.retry_attempts || 0), 0);
  const feedsWithRetries = runs.reduce((sum, run) => sum + Number(run.metrics && run.metrics.feeds_with_retries || 0), 0);
  const maxActiveRequests = runs.reduce((max, run) => Math.max(max, Number(run.metrics && run.metrics.max_active_requests || 0)), 0);
  return {
    runs: runs.length,
    elapsed_ms: { p50: percentile(elapsed, .5), p90: percentile(elapsed, .9), p95: percentile(elapsed, .95) },
    feed_completion_p90_ms: {
      p50: percentile(completionP90, .5),
      p90: percentile(completionP90, .9),
      p95: percentile(completionP90, .95)
    },
    queue_wait_p90_ms: {
      p50: percentile(queueP90, .5),
      p90: percentile(queueP90, .9),
      p95: percentile(queueP90, .95)
    },
    retry_queue_wait_p90_ms: {
      p50: percentile(retryQueueP90, .5),
      p90: percentile(retryQueueP90, .9),
      p95: percentile(retryQueueP90, .95)
    },
    slowest_feed_completion_ms: {
      p50: percentile(slowest, .5),
      p90: percentile(slowest, .9),
      max: slowest.length ? Math.max(...slowest) : null
    },
    failed_feeds: failed,
    failed_feed_rate: feedCount ? +(failed / feedCount * 100).toFixed(3) : null,
    feeds_with_retries: feedsWithRetries,
    max_active_requests: maxActiveRequests,
    transport_attempts: attempts,
    retry_attempts: retryAttempts
  };
}

function reductionPercent(base, candidate) {
  if (!Number.isFinite(base) || !Number.isFinite(candidate) || base === 0) return null;
  return +((base - candidate) / base * 100).toFixed(2);
}

const inputPaths = process.argv.slice(2);
if (inputPaths.length < 1 || inputPaths.length > 2) {
  console.error("Usage: node benchmarks/edge/analyze-scheduler-ab.mjs mixed-results.json");
  console.error("   or: node benchmarks/edge/analyze-scheduler-ab.mjs fifo.json lpt.json");
  process.exit(2);
}
let fifo;
let lpt;
if (inputPaths.length === 1) {
  const mixed = JSON.parse(fs.readFileSync(inputPaths[0], "utf8"));
  if (!Array.isArray(mixed)) throw new Error(inputPaths[0] + " must contain an RSSLLBench export array");
  fifo = mixed.filter(run => run.scheduler_mode === "fifo");
  lpt = mixed.filter(run => run.scheduler_mode === "lpt");
  if (!fifo.length || !lpt.length || fifo.length + lpt.length !== mixed.length) {
    throw new Error("Mixed export must contain non-empty fifo and lpt runs only; check scheduler_mode labels.");
  }
} else {
  fifo = load(inputPaths[0], "fifo");
  lpt = load(inputPaths[1], "lpt");
}
const fifoSummary = summarize(fifo);
const lptSummary = summarize(lpt);
const pairCount = Math.min(fifo.length, lpt.length);
const pairs = Array.from({ length: pairCount }, (_, index) => ({
  round: index + 1,
  fifo_elapsed_ms: fifo[index].elapsed_ms,
  lpt_elapsed_ms: lpt[index].elapsed_ms,
  elapsed_reduction_pct: reductionPercent(Number(fifo[index].elapsed_ms), Number(lpt[index].elapsed_ms)),
  fifo_feed_completion_p90_ms: fifo[index].metrics && fifo[index].metrics.feed_completion_p90_ms,
  lpt_feed_completion_p90_ms: lpt[index].metrics && lpt[index].metrics.feed_completion_p90_ms,
  feed_completion_p90_reduction_pct: reductionPercent(
    Number(fifo[index].metrics && fifo[index].metrics.feed_completion_p90_ms),
    Number(lpt[index].metrics && lpt[index].metrics.feed_completion_p90_ms)
  )
}));
console.log(JSON.stringify({
  fifo: fifoSummary,
  lpt: lptSummary,
  paired_rounds: pairs,
  paired_median_elapsed_reduction_pct: percentile(
    pairs.map(pair => pair.elapsed_reduction_pct).filter(Number.isFinite), .5
  ),
  paired_median_feed_completion_p90_reduction_pct: percentile(
    pairs.map(pair => pair.feed_completion_p90_reduction_pct).filter(Number.isFinite), .5
  ),
  interpretation: "Positive reduction means LPT is faster. Compare failure rate, retry attempts, slowest-feed tail and max concurrency before accepting a speed gain."
}, null, 2));
