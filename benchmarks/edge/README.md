# Edge 浏览器端解析与内存基准

## 目的

在用户实际 Edge/Chromium 引擎中，对照迁移前 JS XML 解析器与当前 release Rust/WASM 解析器。测试覆盖 RSS 2.0 的 100、1,000、5,000、10,000 条目，计时包含：

- JS：旧版 DOMParser + 旧版 populateFromXML 及条目字段提取；
- Rust/WASM：WASM XML 解析、JSON 返回值解析、日期对象恢复。

两侧使用相同生成数据和相同浏览器。结果报告 P50/P95/平均耗时及 Chromium 可用时的 JS heap 快照。

## 运行

1. 在 GitHub Actions 下载 rssll-wasm-extension-assets Artifact，将其中 rssll_wasm.js 和 rssll_wasm_bg.wasm 放入仓库 wasm/ 目录。
2. 在仓库根目录启动本地 HTTP 服务，例如运行 python -m http.server 8765。
3. 用 Edge 打开 http://127.0.0.1:8765/benchmarks/edge/，点击“运行 Edge 基准测试”。
4. 将页面最终 JSON 结果完整复制保存。建议关闭其他标签页和扩展后台任务，分别运行 3 次，比较每次 P50 中位数。
5. 同一台机器、同一 Edge 版本、同一电源模式下重复测试。

## 结果解释

- rust_over_js_p50 小于 1 表示 Rust/WASM 路径更快；大于 1 表示更慢。
- performance.memory 是 Chromium 非标准 JS heap 指标，不等于 Edge 进程总内存，也不包括浏览器原生 XML DOM、WASM 线性内存、其他扩展或 GPU 进程。heap delta 受 GC 影响，只能作为辅助数据。
- 解析器测试不等于完整扩展刷新测试。真实刷新还包括网络、代理、响应哈希、差异计算、Storage、书签 API、Offscreen/Service Worker 调度和 UI。不得将本页耗时直接描述为完整刷新耗时。
- 真实 Edge 扩展的进程峰值/常驻内存需在 Edge 任务管理器（Shift+Esc）按扩展/Offscreen/Service Worker 进程记录；完整刷新应使用同一批订阅源、相同缓存状态，至少重复 10 次，并分别记录冷启动与热刷新。

## 功能约束

本目录只增加独立基准页，不更改扩展运行路径，不写入浏览器存储，不更改 main。