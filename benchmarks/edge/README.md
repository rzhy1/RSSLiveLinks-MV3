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

## 真实扩展刷新与内存采集（候选 Rust/WASM 版）

本分支还提供了默认关闭的 Offscreen 性能探针。它只在扩展 Offscreen 文档的 localStorage 中设置开关后采集，不写入订阅/已读数据。

1. 用单独的 Edge 测试配置文件安装本分支，不要覆盖你正在使用的正式扩展；先用仓库根目录的 build-rust-wasm.cmd 生成 wasm/ 资源，再从 edge://extensions 加载解压目录。
2. 打开 edge://inspect/#pages，找到该扩展的 background.html（Offscreen document）并点击 inspect。
3. 在 Offscreen DevTools Console 执行：
   `localStorage.setItem("RSSLL_BENCHMARK", "1"); location.reload();`
4. 重新打开 Offscreen DevTools，执行 `RSSLLBench.status()` 确认 enabled 为 true。
5. 让同一批订阅源完成一次刷新。探针会记录每轮刷新总耗时、订阅数、每个订阅的初始队列等待、失败重试队列等待、实际并发/队列深度、网络链路总等待、最后一次尝试耗时、解析、差异计算、worker 总耗时，以及 Offscreen JS heap 刷新前、刷新中（约 25%/50%/75% Feed 完成时）和刷新后快照。
6. 执行 `copy(RSSLLBench.export())` 复制 JSON 结果。Edge 任务管理器（Shift+Esc）同时记录 RSS Live Links / Offscreen 相关进程在刷新前、刷新中、刷新后的内存。至少进行 10 次热刷新，并单独记录一次扩展冷启动。
7. 测完后执行 `localStorage.removeItem("RSSLL_BENCHMARK"); location.reload();` 关闭探针。

注意：探针会把本轮订阅 URL 和阶段耗时保存在当前 Offscreen 页面内存中；导出 JSON 前请确认你愿意在本地查看这些订阅 URL，不要公开上传包含私有订阅地址的原始结果。JS heap 不是进程总内存，Edge 任务管理器数据才用于评估进程级内存。

## 原版 JS 对照

原版代码基线为 a4ba8ec927b49dec095ca4e94e97f08603c55413。应在另一个独立 Edge 测试配置文件中安装该提交的扩展，并导入同一份订阅配置。对两版使用相同订阅源、并发设置、代理设置和刷新策略，分别记录：

- 冷启动后第一次全量刷新；
- 缓存和连接预热后的 10 次热刷新；
- 每次刷新完成时间及失败/超时订阅数；
- Edge 任务管理器中扩展相关进程的峰值和稳定内存。

本分支探针为当前候选版本提供阶段明细及 `memory_during` 的分阶段 JS Heap 快照；原版总刷新时间和进程内存可用 Edge DevTools Performance 录制及 Edge 任务管理器采集。不要将不同 Edge 配置文件的扩展内存进程混在一起统计。


## 第二轮性能优化候选分支

本候选分支在保留 Rust/WASM RSS/XML parser、数据模型、状态处理和已读状态修复的前提下，调整了集成边界：

- 条目差异计算恢复为 feedWorker.js 内原生 JavaScript，不再把旧 GUID、完整旧条目 Map 和新条目数组分别 JSON.stringify 后送入 WASM，再 JSON.parse 返回值。
- Rust diff 核心仍保留在 Rust crate 和原生/WASM 测试中，作为可选算法与回归参考；当前扩展刷新路径不调用它。
- 不需要全量数据往返的路径继续由 JS 直接维护 Date 对象和现有 Feed 数据结构。
- 请求队列对相同 URL 的待执行/进行中任务去重并合并完成回调；手动优先刷新会把该 URL 的旧排队任务提升到队首。正常新 Feed 与失败重试使用独立队列，重试排在正常任务之后。
- HTTP 404/410 作为终止性本轮失败，并在内存中冷却 15 分钟；手动优先刷新可绕过冷却。HTTP 429 不再对公共代理重试，读取 `Retry-After` 并用于下一轮调度；网络错误、超时和 520/522 等网关错误仍保留有限直连/代理回退。每个 Feed 的整条传输链有总预算，但单次尝试仍使用订阅配置的完整超时，不为追求速度缩短慢源等待。
- 解析基准对每个完全相同的 XML 字符串先预热 20 次，再分别采样 30 次，报告 P50/P90/P95/平均值。JS 与 Rust/WASM 两侧使用同一个 source 字符串。

注意：429 后续重试仍由 Feed 现有失败退避调度控制；本轮不会用公共代理重复打源站。520/522 仍允许回退，不能简单当作订阅永久失效。完整刷新耗时仍需 Edge 实机验证，CI parser benchmark 不代表完整刷新。


Validation note: benchmark and retry-path regression tests are part of this candidate's CI checks.

Validation rerun requested after correcting test assertion.


## 真实网络队列调度 A/B（FIFO vs 历史耗时优先 LPT）

本实验在同一候选扩展、同一 Edge 配置文件内切换调度策略，避免 JS/Rust 版本、扩展构建或浏览器配置差异混入结果。实验开关只作用于“刷新全部/刷新分组”的批量排队顺序：

- `fifo`：按当前订阅列表原始顺序入队，作为 FIFO 基线。
- `lpt`：按历史请求耗时从长到短稳定排序，并使用历史耗时作为队列优先级。
- 单个 Feed 手动刷新仍保持最高优先级；相同 URL 合并、正常队列优先于重试队列的规则不变。
- 两组共用完全相同的请求实现、超时、总预算、重试次数、Retry-After、404/410 冷却、520/522 回退、代理列表和最大并发数。A/B 开关不会修改这些参数。

### 切换策略

在 Offscreen DevTools Console 中执行以下一条命令并刷新 Offscreen 页面：

```js
localStorage.setItem("RSSLL_SCHEDULER_MODE", "fifo");
```

或切换到历史耗时优先：

```js
localStorage.setItem("RSSLL_SCHEDULER_MODE", "lpt");
```

切换后不需要、也不要 reload Offscreen：调度模式会在每次批量刷新时即时读取，而 reload 会重建 Feed 对象并丢失当前会话中的历史耗时样本，导致 LPT 退化成原始顺序。确认探针开启后，每轮导出 JSON 顶层会有 `scheduler_mode`，必须分别显示 `fifo` 和 `lpt`。未设置或非法值默认使用 `lpt`。完成测试后可恢复现有默认行为：

```js
localStorage.removeItem("RSSLL_SCHEDULER_MODE");
```

### 实验步骤

1. 固定同一份 99 Feed 订阅配置、Edge 版本、Windows 电源模式、代理出口、代理开关、网络超时、最大并发数；关闭其他会大量占用网络的任务。
2. 先进行至少 2 轮预热，不计入统计；确认所有 Feed 的历史耗时数据已建立。两种策略均使用同一份 Offscreen 持久状态，不能清空 Feed 的历史耗时字段或重新导入配置。
3. 采用交错顺序降低网络时段偏差：FIFO、LPT、LPT、FIFO 为一个区组；至少完成 5 个区组（每组 10 次有效热刷新）。每轮都刷新完全相同的 Feed 集合，不要在组间编辑订阅或并发设置。
4. 若出现网络整体异常（本机断网、代理节点切换、浏览器休眠/重启），标记该轮并对两组同时剔除；单个 Feed 自身的 404/429/超时/520/522 不得随意剔除，应保留为真实结果。
5. 预热完成后先执行 `RSSLLBench.clear()` 清空预热数据。按 FIFO、LPT、LPT、FIFO 的顺序完成 5 个区组（每组各 10 轮），中间只修改模式、不 reload。全部结束后执行 `copy(RSSLLBench.export())` 导出一个混合 JSON；同时记录 Edge 任务管理器扩展进程内存，但不要把 JS Heap 当成进程内存。
6. 对照整轮耗时 P50/P90/P95、Feed 完成时间 P50/P90/P95、队列等待 P50/P90/P95、最慢 Feed 完成时间、失败 Feed 数、重试/代理尝试数。尤其观察 P90 与最大值，不只看平均值。

### 判定标准

- 主要目标：LPT 相对 FIFO 的整轮刷新 P90 和 Feed 完成时间 P90 均下降；慢源完成时间/最慢 Feed 不恶化。
- 次要目标：队列等待 P90 下降，且失败率、Feed 成功数、代理回退保障没有退化。
- 必须确认两组的并发峰值相同，超时与回退配置相同；任何通过缩短单次超时、总预算、减少重试或提前放弃慢源得到的时间改善均判为无效。
- 若只改善队列等待但整轮 P90 不变，说明网络服务时间仍是主瓶颈；若普通 Feed 的完成时间下降但慢源尾部变差，则不能判为通过。
- 当前探针会记录每个 Feed 的首次取得槽位时间、完成时间、队列等待和服务阶段时间，并在每轮输出 P50/P90/P95。队列等待是单 Feed 指标，不得把所有 Feed 的等待时间求和当作整轮耗时。

本实验是同一真实网络下的策略对照，不是 GitHub CI 能代替的模拟测试。自动化测试只验证策略切换不改变队列保障；真实收益必须以 Windows Edge 导出的多轮数据为准。

### 结果自动汇总

将整个交错实验的探针导出保存为 `scheduler-ab.json`，在仓库根目录执行：

```bash
node benchmarks/edge/analyze-scheduler-ab.mjs scheduler-ab.json
```

脚本也兼容两个独立文件：`node benchmarks/edge/analyze-scheduler-ab.mjs fifo.json lpt.json`。

脚本会校验每轮记录的 `scheduler_mode`，输出两组刷新耗时、Feed 完成 P90、队列等待 P90、慢源最大完成时间、失败率、重试数，以及按轮次配对的改善百分比。正数代表 LPT 更快。若两组有效轮数不同，配对比较只使用相同序号的轮次；最终判断仍应优先看交错区组的中位改善，并检查失败率和慢源尾部是否恶化。
