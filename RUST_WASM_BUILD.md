# Rust/WASM 本地构建

本仓库仍是 Manifest V3 扩展。浏览器入口、Offscreen DOM、Chrome/Edge API、浏览器网络请求和本地存储继续由 JavaScript 适配；Feed 解析、条目差异、状态和策略逻辑优先由 Rust/WASM 执行。

## Windows 11 构建

先安装 Rust stable、wasm32 目标和 Node.js（可选，用于生成代码语法检查），在仓库根目录运行：

```cmd
build-rust-wasm.cmd
```

脚本会：
1. 检查 Cargo，安装 `wasm32-unknown-unknown` target。
2. 若缺少工具，安装与项目绑定版本一致的 `wasm-bindgen-cli 0.2.129`。
3. 运行 `cargo test --workspace`。
4. 编译 `rssll-wasm` Release WASM。
5. 生成 `wasm/rssll_wasm.js` 和 `wasm/rssll_wasm_bg.wasm`。

随后在 Edge/Chrome 的扩展管理页面重新加载解压后的仓库目录。Offscreen 页面会尝试加载 WASM；若 WASM 文件不存在或初始化失败，会记录警告并回退旧 JavaScript 实现。

## CI 构建产物

Rust/WASM 工作流会生成两个 Artifact：

- `rss-live-links-mv3-rust-wasm`：完整可解压安装的扩展目录 ZIP，已包含 Rust/WASM 文件。
- `rssll-wasm-extension-assets`：仅包含浏览器加载器 JS 与 WASM 二进制，供已有源码目录补充使用。
- 产物保留期：14 天。

下载完整扩展 ZIP 后解压到一个独立目录，在 Edge/Chrome 的扩展管理页选择“加载解压缩的扩展程序”。如果只下载 WASM assets，则将文件放入仓库根目录 `wasm/` 文件夹，再重新加载扩展。

## 重要说明

- 不要把 `wasm/` 目录中的生成文件提交到源码仓库；目录已加入根目录 `.gitignore`。
- 不要删除 `rust-loader.js`、`feedWorker.js` 中的 JS 回退路径。
- 不要把浏览器 fetch/XHR、Chrome/Edge API、DOMParser、Canvas 或 localStorage 迁入 Rust 原生网络/系统 API；它们必须继续走浏览器适配层。
- 当前自动化 CI 已覆盖 Rust 原生测试、WASM 编译、Node 对真实编译 WASM 的执行测试和 JavaScript 语法检查。Edge/Chrome 实机安装、Offscreen 生命周期和用户真实订阅数据回归仍需验收。
