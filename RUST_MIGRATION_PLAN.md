# RSS Live Links MV3：Rust 迁移审查与实施计划

> 基线分支：`main`  
> 基线提交：`a4ba8ec927b49dec095ca4e94e97f08603c55413`  
> 基线版本：`1.9.5.3`  
> 审查日期：2026-12-14  
> 工作分支：`rust-migration/phase-1-audit`

## 1. 结论

本项目可以把主要业务核心迁移到 Rust，并通过 WebAssembly（WASM）在 Chromium/Edge Manifest V3 扩展中运行；但不能合理地把扩展做成完全没有 JavaScript 的单一 Rust 程序。

Manifest V3 的 Service Worker 入口、Chrome 扩展 API、Content Script、Offscreen Document、Popup/Options 页面仍需要浏览器可识别的 JavaScript/HTML/CSS 入口。推荐采用：

- **Rust/WASM Core**：Feed 数据模型、RSS/Atom/JSON Feed 解析、字段归一化、条目指纹/去重、内容变更判断、刷新状态机和重试决策。
- **JavaScript Browser Adapter**：Chrome/Edge API、网络请求实际执行、标签页和书签操作、定时器/闹钟、消息桥接、WASM 加载。
- **现有 UI 暂时保留**：Popup、Options、Subscribe、Updated 页面先继续使用现有 HTML/CSS/JS，通过兼容接口调用 Rust Core；不在第一轮重写界面。

迁移必须以行为兼容为首要目标，不以代码行数或“Rust 化比例”为目标。

## 2. 当前仓库基线

- 默认分支：`main`；当前基线提交：`a4ba8ec927b49dec095ca4e94e97f08603c55413`。
- Manifest V3，版本 `1.9.5.3`，最低 Chromium 版本 109。
- 仓库树共 91 个文件；包含扩展源码、6 种语言目录、图片资源、测试、许可证文件、历史发布 ZIP 和 Trae HTML 分享 ZIP。
- 当前没有 `Cargo.toml`、Rust 源码目录、`package.json` 或独立 JS 构建配置。
- 当前自动化测试为 `tests/request-recovery.test.js`；GitHub Actions 使用 Node.js 22 执行 `node --test tests/*.test.js`。
- 基线提交对应的最近一次 Request lifecycle tests 工作流运行成功：run ID `49278071151`。
- 当前已有测试覆盖：直连失败后代理 HTTP 522 的错误诊断、Feed 刷新 generation 递增、旧 generation 响应不得覆盖新状态。测试数量仍明显不足以支撑解析器和状态模型迁移。

## 3. 源码模块盘点与迁移边界

| 模块 | 当前职责 | Rust 迁移策略 |
| --- | --- | --- |
| `service_worker.js` | MV3 生命周期、Offscreen 创建、alarms、tabs、scripting、action、contextMenus、bookmarks API 转发 | 保留 JS；只做稳定、薄的浏览器适配层 |
| `background.html` | Offscreen Document 宿主及脚本加载顺序 | 保留；后续只调整 WASM 加载入口 |
| `background.js` | 后台主流程、Feed/Tab 状态、消息处理、序列化、本地存储、发现候选、图标处理 | 拆出纯业务逻辑迁入 Rust；Chrome API、DOM、Canvas、localStorage 相关边界留在 JS |
| `feed.js` | Feed 模型、刷新生命周期、generation、防旧响应、未读/已读状态、条目裁剪和重试时间 | 优先迁移领域模型与状态机；保留 JS 兼容 Facade，逐步替换 |
| `feedWorker.js` | 网络结果处理、RSS/Atom/XML 与 JSON Feed 解析、元数据和条目提取、内容变化检测 | 第一批 Rust 核心模块；建立 JS/Rust 解析结果一致性测试 |
| `xmlhttp.js` | 并发请求队列、直连 fetch、XHR 回退、CORS Proxy 回退、超时、失败历史 | 请求由 JS 执行；队列策略、重试状态机可逐步迁入 Rust。不可把浏览器网络能力假设成 WASM 自带能力 |
| `bookmarks.js` | Feed 与浏览器书签文件夹/条目同步、迁移和删除处理 | 书签 API 保留 JS；差异计算、同步计划可迁 Rust |
| `findrss.js` | 页面 Content Script，扫描 RSS/Atom/JSON Feed 入口并向扩展发送消息 | DOM 扫描和注入保留 JS；纯 URL/候选归一化逻辑可迁 Rust |
| `context.js` | 右键菜单定义与注册 | Chrome contextMenus API 留在 JS；静态定义可保留 JS 或数据化 |
| `bgbridge.js` | Popup/Options/Subscribe 与 Offscreen 后台之间的消息桥 | 保留 JS，作为兼容层；后续可收敛消息协议 |
| `popup.js`、`options/options.js`、`options/ui.js`、`options/i18n.js` | 弹窗、设置、订阅管理、导入导出和国际化 UI | 第一阶段不重写；保留现有交互与 DOM |
| `subscribe.js`、`updated.js`、`tabrss.js` | 订阅确认、升级页、标签页 RSS 辅助 | 保留 JS UI/浏览器适配 |
| `utilities.js` | 日期、URL、文本、排序及字符串指纹等通用逻辑 | 按纯函数拆分；逐项迁 Rust 并保留兼容测试 |
| `webWorker.js`、`webWorkerRun.js` | 独立 Worker 请求执行封装 | 暂列待确认模块；background.html 当前未加载它们，先查全仓引用再决定是否保留 |
| `xml4script/tinyxmlsax.js`、`tinyxmlw3cdom.js` | 旧式 XML SAX/DOM 实现 | 当前 Offscreen 主流程使用浏览器 DOMParser；先确认全仓引用及许可，再决定替换/删除，不直接照搬到 Rust |
| `_locales/*/messages.json`、`img/*`、HTML/CSS | 多语言和扩展静态资源 | 原样保留，不纳入 Rust 核心迁移 |

## 4. 已确认的关键约束和风险

### 4.1 MV3 浏览器 API 边界

Service Worker 必须保留可被 Manifest 指定的 JS 入口。Chrome/Edge 的 tabs、bookmarks、scripting、alarms、action、contextMenus、offscreen 等 API 应由 JS Adapter 调用，再把结构化数据传给 WASM。

### 4.2 WASM 打包与 CSP

当前 Manifest 的扩展页 CSP 是：

`script-src 'self'; object-src 'self'`

WASM 方案落地时需要按目标 Chromium/Edge 版本验证并调整扩展页 CSP，允许本地打包 WASM 所需的 `wasm-unsafe-eval`。所有 JS/WASM 必须随扩展一起打包，不能从远程地址加载执行代码。CSP 变更应放在 WASM 最小验证阶段，而不是现在提前修改生产 Manifest。

### 4.3 请求不能简单改写成 Rust HTTP 客户端

现有请求层包含 Cookie 隔离（直连 fetch 使用 `credentials: 'omit'`）、XHR 兼容回退、代理优先策略、直连/代理切换、超时和请求历史。若改成 Rust 原生 HTTP 客户端，会绕过浏览器代理、扩展权限、CORS 和用户网络环境，行为不等价。应让 JS 执行浏览器 fetch/XHR，由 Rust 计算下一步请求策略并处理结果。

### 4.4 刷新状态与数据兼容

`Feed` 中的 generation 防护、代理偏好、错误恢复、失败退避、TTL、未读/已读状态、已删除条目状态、条目排序和裁剪都属于兼容性关键点。必须保留现有配置 ID、Feed URL、书签目录名、导入导出格式及本地存储键；禁止直接更换存储结构而没有迁移和回滚方案。

### 4.5 哈希实现与文档描述需核对

`feedWorker.js` 使用 `sha256Sync(txt)` 做 Feed 原文变更检测；`utilities.js` 中同名实现的注释却说明它是简单字符串哈希、不是密码学哈希，并返回 `sync_` 前缀的 32 位结果；`NOTICE` 又记载曾加入 SHA-256 哈希。迁移前需确认当前线上路径是否还有其他 SHA-256 实现，并用真实 Feed 样本验证。Rust 侧应明确使用稳定、可跨版本复现的哈希算法，避免 JS/Rust 混用导致每次刷新都误判内容变化。

### 4.6 许可

仓库包含 LGPL-3.0 的 `LICENSE`、GPL-3.0 的 `COPYING` 和 `NOTICE`。迁移时保留原始版权、许可证、NOTICE 和修改记录；新增 Rust 依赖必须审查许可证兼容性，不能因重写而移除原项目的许可义务。

## 5. Rust 目标目录建议

第一阶段只建立结构，不立即搬迁业务代码：

```text
rust/
  Cargo.toml
  crates/
    rssll-core/
      Cargo.toml
      src/
        lib.rs
        model/
        parser/
        normalize/
        fingerprint/
        refresh/
    rssll-wasm/
      Cargo.toml
      src/
        lib.rs
extension/
  ...（现有扩展资源逐步迁入，第一阶段不搬目录）
tests/
  fixtures/
  parity/
```

建议优先采用 Rust 库 crate + WASM 绑定的分层方式。具体 XML/JSON crate、日期解析 crate 和 wasm-bindgen 版本在依赖评估后锁定；第一阶段不盲目引入大量依赖。

## 6. 分阶段实施顺序

1. **阶段一：审查和基线（当前阶段）**  
   完成模块盘点、关键调用链、测试覆盖清单、Rust 接口边界、许可/依赖风险；补齐迁移计划文档。暂不改变现有扩展运行行为。
2. **阶段二：Rust Core 与 WASM 接入（核心实现已完成，实机验收待做）**  
   已建立 Cargo workspace、wasm-bindgen 接口、Windows 构建脚本和 WASM 加载器；Rust 已实现源文本哈希、RSS 2.0/Atom/RDF 1.0/JSON Feed 解析、条目指纹/差异、未读/已读计数、状态迁移、TTL/重试/代理策略。保留 JS 回退路径。后续完成 Edge/Chrome 实机加载和全量 Feed 样本差异对照。
3. **阶段三：Feed 模型、归一化、指纹与去重（进行中）**  
   FeedItem/FeedMetadata 数据结构、URL 解析、GUID 回退策略、条目指纹、差异计算、Feed 条目保留和 DeletedSeenStates 裁剪已进入 Rust；继续补齐字段兼容、GUID 边界和历史存储样本对照，再扩大默认 Rust 覆盖范围。
4. **阶段四：刷新状态机与网络策略（部分纯函数已迁移）**  
   generation、TTL、失败退避、代理偏好和第十轮强制直连决策已提供 Rust/WASM 实现；继续迁移刷新生命周期和策略决策。JS 继续实际执行 fetch/XHR。验证 200/304/4xx/5xx/522、超时、断网、并发和旧响应竞态。
5. **阶段五：书签/存储/消息适配（书签差异计划已迁移）**  
   书签 create/move/update/delete 计划、配置替换归一化和配置合并计划已由 Rust 计算；Chrome Bookmarks API、localStorage 写入和 UI 更新仍由 JS 执行。后续迁移消息数据模型，并提供旧数据兼容、导入导出和回滚验证。
6. **阶段六：UI 与发布打包评估**  
   只有在核心稳定后才评估是否把 Popup/Options 改成 Rust/WASM UI；完善 Edge/Chrome 打包、CSP、安装升级、性能、内存和回归测试。

## 7. 必须新增的测试门槛

- 解析：RSS 2.0、Atom 1.0、RDF/RSS 1.0、JSON Feed；命名空间、CDATA、相对链接、缺失 GUID、日期异常、空字段、非法 XML/JSON、HTML 错误页。
- 条目：GUID/URL/标题指纹、重复条目、条目删除、顺序变化、描述截断、相同内容不同元数据。
- 状态：未读/已读/已看、已删除条目的状态保存、Feed 元数据更新、TTL、失败退避、成功恢复。
- 并发：请求排队、并发上限、手动刷新优先级、重复 URL、取消/超时、失败回调仅一次、槽位只释放一次。
- 竞态：刷新 generation、旧请求迟到、Offscreen 重建、Service Worker 冷启动/休眠恢复、Popup 关闭重开。
- 网络：直连 fetch、XHR 回退、代理禁用、代理优先、代理失败后直连、HTTP 522、Cookie 不发送。
- 兼容：旧配置导入、OPML 导入导出、书签目录和条目同步、升级后原有订阅及已读状态不丢失。
- 浏览器：Edge 与 Chrome 的实际加载、更新、重启、权限和 CSP 验证。

## 8. 第一阶段验收标准

- [x] 锁定当前 main 基线和提交 SHA。
- [x] 盘点仓库文件及主要业务模块。
- [x] 确认现有 CI 命令和最近一次基线结果。
- [x] 确认 MV3 / Offscreen / 浏览器 API 的 JS 边界。
- [x] 确认许可文件和 WASM/CSP 约束。
- [x] 补齐完整调用链与哈希实现核对（详见 `RUST_MIGRATION_BASELINE.md`）。
- [x] 增加 RSS 2.0、Atom 1.0、JSON Feed、非法 XML fixtures，以及 Feed 差异/哈希行为基线测试。
- [ ] 完成 Cargo/WASM 最小构建与 Edge 加载验证（属于第二阶段，不在第一阶段验收范围内）。

**当前状态：第一阶段审查已完成；Rust/WASM 核心解析、条目差异、刷新策略及已读状态已有实现，并通过原生/WASM/Node CI。扩展运行时已具备优先调用 Rust、失败回退 JS 的接入路径。尚未完成 Edge/Chrome 实机验收、全量历史 Feed 对照、书签/存储/消息层迁移和发布包验证。详细结果见 `RUST_MIGRATION_BASELINE.md`。**
