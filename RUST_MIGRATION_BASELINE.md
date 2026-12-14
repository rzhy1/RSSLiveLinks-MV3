# RSS Live Links MV3：第一阶段调用链与行为基线

> 对应工作分支：`rust-migration/phase-1-audit`  
> 审查基线：`main` @ `a4ba8ec927b49dec095ca4e94e97f08603c55413`  
> 扩展版本：`1.9.5.3`  
> 本文只记录当前源码行为，不代表已完成 Rust 实现。

## 1. 后台运行与启动调用链

```text
manifest.json
  └─ background.service_worker = service_worker.js
       ├─ importScripts(context.js)
       ├─ ensureOffscreenDocument()
       ├─ setupAlarms()
       ├─ registerContextMenus()
       ├─ tabs/bookmarks 事件监听
       └─ 将 UI、书签、action 请求转发给 Offscreen

background.html（Offscreen Document）
  ├─ utilities.js
  ├─ tabrss.js
  ├─ feed.js
  ├─ bookmarks.js
  ├─ background.js
  ├─ xmlhttp.js
  └─ feedWorker.js
```

脚本加载顺序有依赖关系：`feed.js` 依赖 utilities 中的通用函数；`background.js` 使用 Feed、bookmarks 和请求管理器；`feedWorker.js` 使用 utilities、XML DOM API 和请求管理器。Rust/WASM 初始化必须发生在调用 Rust 导出函数之前，不能只在某个页面异步加载 WASM 而不处理后台启动竞态。

## 2. 一次 Feed 刷新完整链路

```text
Feed.loadFeed()
  ├─ 检查 updating / 卡住请求恢复
  ├─ 增加 requestGeneration
  ├─ 根据 preferProxy 决定本轮优先顺序（每 10 轮强制直连）
  └─ localRunRequest()
       └─ feedWorker.runUpdate()
            └─ XMLHttpRequestManager.runRequest()
                 ├─ 队列、并发槽位、手动刷新优先级
                 ├─ 直连 fetch(credentials: omit)
                 ├─ 直连失败后 XHR 再试
                 ├─ 允许的 CORS 代理逐个回退
                 └─ 收集每次尝试的端点、状态、耗时和原因
                      └─ handleResponse()
                           ├─ XML：BOM/空白清理、HTML 错误页识别、
                           │       CDATA 外裸 & 修复、DOMParser
                           └─ JSON：JSON.parse / JSON Feed 字段提取
                                └─ populateFromXML / populateFromJSON
                                     ├─ Feed 标题/主页/图标/TTL/日期
                                     ├─ 条目 GUID 与字段归一化
                                     └─ processItems()
                                          ├─ 新增/删除/修改统计
                                          ├─ 重复 GUID 指纹区分
                                          └─ metadataChanged
                                               └─ endUpdate()
                                                    └─ Feed.handleUpdate()
                                                         ├─ generation 过期保护
                                                         ├─ 代理偏好维护
                                                         ├─ populate / applyMetadata
                                                         ├─ seen/unread 状态重算
                                                         └─ 更新回调与持久化
```

## 3. 浏览器消息和状态链路

- Popup/Options/Subscribe 通过 `bgbridge.js` 发起 `rssll_get_state`、`rssll_call` 等消息。
- Offscreen 主逻辑处理应用状态、Feed 模型、DOMParser、Canvas 图标等；Service Worker 处理 MV3 限制下的 tabs、bookmarks、scripting、action、alarms、contextMenus。
- 书签方法经 `bookmarks.js` 的包装层调用；Offscreen 不可用的浏览器书签 API 通过 `rssll_bookmarks` 转给 Service Worker。
- 页面 `findrss.js` Content Script 扫描候选 Feed，通过 `validate_feed_candidates` 消息提交后台；后台执行候选校验和常见路径探测。
- 主数据仍使用 Offscreen Document 的 `localStorage`，不是 `chrome.storage` 或 IndexedDB。已确认使用的键包括 `version`、`options`、`seenStates`、`folderIds` 和 `feed:<URL>`。Rust Core 不应直接改动这些键或配置 JSON 结构。

## 4. 哈希实现核查结果（重要修正）

此前仅根据 `NOTICE` 中“SHA-256 hashing”描述，不能确认当前运行时的真实实现。逐文件核查 `background.js`、`feedWorker.js`、`utilities.js`、`xmlhttp.js` 后，结果如下：

1. `feedWorker.js` 的 `hasContentChanged(data, txt, txtHash)` 在未传入 `txtHash` 时调用 `sha256Sync(txt)`。
2. XML 和 JSON 的实际调用均传入 `null`，没有在请求层预计算哈希。
3. 当前源码中没有 `crypto.subtle.digest`、`crypto.subtle` 或其他 SHA-256 实现调用。
4. `utilities.js` 的 `sha256Sync` 实际为逐字符 32 位整数滚动哈希，返回格式 `sync_<hex>_<length>`，不是 SHA-256。
5. 因此当前 Feed 原文变更检测实际走的是这个非密码学回退哈希；`NOTICE` 的 SHA-256 描述与当前代码不一致，需在后续维护中修正文档或明确引入真正 SHA-256。

**迁移要求：** 第一版 Rust 必须先与当前 `sync_<hex>_<length>` 算法逐字节/逐 UTF-16 code unit 对齐，保证现有存储的 `txtHash` 可比较。若以后切换真正 SHA-256，必须采用版本化哈希前缀或显式清空/迁移哈希，不能让全部订阅在升级后无解释地被判定为内容变化。

## 5. 第一阶段发现的待处理风险

### R1 — 哈希实现与 NOTICE 不一致（中）

当前运行时没有 SHA-256 实现，实际走 32 位字符串哈希；文档描述不准确。Rust 迁移不能按 NOTICE 误实现 SHA-256，否则旧哈希无法直接比较。

### R2 — 重复 GUID 的首条重复内容边界（中，需确认产品预期）

`processItems` 遇到同批次重复 GUID 时，对后续项追加内容指纹。当前算法仅检查带指纹的 key 是否已存在；首条记录仍占用原始 GUID。因此当第三条记录与第一条记录内容完全相同、但 GUID 冲突时，它会得到 `guid#fingerprint`，不会被识别为第一条的完全重复项。当前测试先覆盖“后续冲突项的稳定指纹”和“同一指纹后续重复可去重”；是否要修正首条重复边界，应在 Rust 语义冻结前明确，避免新旧实现不一致。

### R3 — 请求策略与浏览器网络栈耦合（高）

fetch/XHR、扩展 host permissions、CORS、浏览器代理、Cookie 行为都由 Chromium 管理。把请求迁成 Rust 原生 HTTP 客户端会改变网络出口和 Cookie 行为。Rust 只能输出请求策略/状态转换，JS Adapter 继续执行浏览器请求。

### R4 — Offscreen 是当前后台业务运行环境（高）

Service Worker 不具备 DOMParser、普通 DOM、Canvas、localStorage 等能力。当前主业务仍运行在 Offscreen Document。第一阶段不可把全部逻辑搬进 Service Worker；WASM 要分别验证 Offscreen 和 Service Worker 的加载环境。

### R5 — 配置、书签目录和本地数据兼容（高）

`NOTICE` 明确要求保留内部配置 ID `RSS Live Links` 和书签文件夹名称。现有 `options`、`seenStates`、`folderIds`、`feed:<URL>` 等存储及 OPML/配置导入导出必须继续兼容。

## 6. 第一阶段新增测试和样本

新增 Node.js 行为基线测试 `tests/feed-core-baseline.test.js`，覆盖：

- 当前回退哈希的确定性与格式；
- 重复 GUID 的指纹后缀；
- 条目未变化时的 metadata-only 路径；
- 同 GUID 条目内容变化被统计为修改，而非新增。

新增未来解析器/WASM 对照用 fixtures：

- `tests/fixtures/rss20.xml`
- `tests/fixtures/atom10.xml`
- `tests/fixtures/jsonfeed.json`
- `tests/fixtures/invalid.xml`

现有 Node CI 环境没有原生浏览器 `DOMParser`，所以本阶段没有假装用 Node 对这些 XML fixtures 完成浏览器解析测试。第二阶段应在真实浏览器/兼容 DOM 测试环境中导出 JS 解析结果作为 golden baseline，再与 Rust/WASM 输出逐字段比较。

## 7. 基线测试执行

仓库现有工作流执行：

```bash
node --test tests/*.test.js
```

迁移分支最新已通过运行：`49281387607`。当前共 7 项测试（原有 3 项 + 新增 4 项），全部通过。

## 8. 第一阶段结论与第二阶段准入条件

第一阶段源码盘点、主要调用链、浏览器 API 边界、存储边界、哈希核查、许可约束、测试基线已经形成。

进入第二阶段前应先确认两项语义：
1. 是否保持当前 32 位源文本哈希兼容，或设计带版本号的 SHA-256 升级策略；
2. 重复 GUID 下与首条记录内容相同的条目，是否应当视为重复并丢弃。

除此之外，Rust Core 首批模块建议冻结为：`feed_model`、`item_model`、`source_hash`、`item_fingerprint`、`item_diff`、`feed_parser`。网络执行、浏览器 API、DOM、存储适配不放入 Core。

## 9. 第二阶段 Rust/WASM 实现状态

对应迁移分支：`rust-migration/phase-1-audit`。

### 已实现的 Rust Core

- `source_hash`：与旧 `sha256Sync` 的 `sync_<hex>_<length>` 输出保持 UTF-16 code-unit 及 32 位溢出兼容。
- `parser`：RSS 2.0、Atom 1.0、RDF/RSS 1.0、JSON Feed；支持命名空间 local name、CDATA、相对链接、裸 `&` 修复、Feed 图标和元数据提取。
- `diff`：FNV-1a UTF-16 内容指纹、重复 GUID 处理、新增/删除/修改统计、metadata-only 更新语义。
- `state`：未读/未看计数、已看/已读状态迁移、TTL 到期时间、失败重试退避、卡住请求阈值、generation 和代理优先策略。
- `bookmarks`：纯书签同步计划，生成 create/move/update/delete 动作及待执行数量。
- `discovery`：Feed 类型检测、宽松 Feed 内容判定和订阅 URL 归一化。
- `config`：配置替换归一化和合并计划；实际写入 localStorage、更新订阅及 UI 回调仍由 JS 执行。
- `retention`：Feed 条目内存保留裁剪、已删除条目的 Seen 状态去重与容量裁剪。

### WASM/扩展接入

- `rssll-wasm` 暴露 JSON 边界接口，避免 JS/Rust 对复杂对象布局产生 ABI 耦合。
- `rust-loader.js` 在 Offscreen 页面异步初始化本地 WASM。
- `feedWorker.js` 在 WASM 就绪时调用 Rust 解析、哈希和差异计算；把 Rust JSON 返回的 `pubDate` 重新转换为 JS `Date`，保持现有排序/UI 对象契约；不可用时保留原 JS 路径。
- `feed.js` 已将纯计数、状态迁移、TTL、重试、generation、代理策略、Feed 条目保留和 DeletedSeenStates 裁剪接入 WASM；浏览器回调、时间对象、DOM、存储和网络执行仍由 JS 管理。
- `bookmarks.js` 已将书签差异计划交给 Rust 计算，仍由现有 JS 逐项调用 Chrome Bookmarks API 并处理回调。
- `background.js` 已将 Feed 内容类型检测、宽松 Feed 判定、候选 URL 归一化、配置替换归一化和配置合并计划接入 Rust；页面扫描、网络探测、localStorage 写入和请求头继续留在 JS。
- Manifest 扩展页 CSP 已增加 `wasm-unsafe-eval`，并保留 MV3 本地脚本限制。
- `build-rust-wasm.cmd` 可在 Windows 上生成 `wasm/rssll_wasm.js` 与 `wasm/rssll_wasm_bg.wasm`。
- Rust CI 上传 `rssll-wasm-extension-assets` Artifact，包含扩展运行所需的本地 WASM/JS 文件。

### 自动化验证现状

- Rust Core 单元测试覆盖解析、哈希、指纹、差异、Seen/Read、TTL、失败退避、代理周期、书签计划、Feed 发现和配置处理。
- WASM 已在 Node.js 中实际执行（不只是编译），覆盖 RSS 2.0、Atom 1.0、RDF/RSS 1.0、JSON Feed、哈希、条目差异、书签计划、Feed 发现、配置处理和状态策略。最新 CI：Rust Core 33 项、WASM adapter 9 项、Node WASM 11 项测试全部通过，其中包含真实 Feed JS 适配器调用已编译 WASM 的集成测试。
- 原有 Node 请求生命周期测试仍单独运行。
- Edge/Chrome 实际扩展加载、Offscreen 重启、历史存储兼容和大量真实订阅源回归仍是待验收项。

### 仍需谨慎处理

1. JS 与 Rust 对日期、Unicode 空白、异常 URL、XML 解析错误的边界行为仍需扩大真实样本对照。
2. Feed/Item 运行时对象仍由 JS 持有；当前迁移的是纯数据计算核心，不是把 MV3 浏览器 API 或 DOM 移入 WASM。
3. 当前 `wasm/` 运行文件由构建脚本/CI Artifact 生成，不直接提交编译产物。直接从源码目录加载扩展时若未先构建 WASM，会自动走 JS 兼容路径。
4. 未完成书签同步、OPML、设置导入导出、存储格式和 UI 层迁移前，不应把本次迁移标记为完整结束。
