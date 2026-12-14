# Instrumented legacy JavaScript baseline

This branch is the pre-Rust implementation at `a4ba8ec927b49dec095ca4e94e97f08603c55413`, with only an opt-in performance probe added to the Offscreen document, refresh-cycle callback and legacy parser. It is intended for a fair full-refresh comparison against `bench/edge-parser-memory`.

## Run in Edge

1. Download the [instrumented legacy JS baseline package](https://github.com/rzhy1/RSSLiveLinks-MV3/actions/runs/49314520919) from the rssll-js-baseline-extension Artifact, then extract it to a separate directory.
2. In a separate Edge test profile, open `edge://extensions`, enable Developer mode, and load this directory as an unpacked extension. Do not replace the extension/profile used for daily reading.
3. Import the same subscription configuration used by the candidate Rust/WASM build. Keep concurrency, proxy, timeout and refresh settings identical.
4. Open `edge://inspect/#pages`, inspect this extension's `background.html` Offscreen document.
5. In its DevTools Console run `localStorage.setItem("RSSLL_BENCHMARK", "1"); location.reload();`.
6. After the Offscreen page reloads, verify `RSSLLBench.status()` reports `enabled: true`.
7. Open the extension popup and click the global “refresh all feeds” control to trigger the same full-refresh workload as the other build. Export the report with `copy(RSSLLBench.export())`.
8. Record Edge process memory with Task Manager (`Shift+Esc`) before, during and after refresh. Repeat at least 10 hot refreshes and one cold-start refresh.

The probe reports refresh-cycle elapsed time, feed count, per-feed network wait, parse time, diff time, worker total time and Offscreen JS heap before/after. It is disabled unless the localStorage switch is enabled.

## Compare

Compare this branch with `bench/edge-parser-memory` in separate Edge test profiles using the same subscription set and network settings. The baseline uses the original JavaScript parser and diff. The candidate uses Rust/WASM parsing and diff. Keep failed/time-out feed counts alongside timing; a faster result that skips feeds is not a valid win.

Do not publish raw exported JSON without checking it for private subscription URLs. JS heap is not total process memory; use Edge Task Manager for process-level memory.
