// Optional Rust/WASM runtime. The extension remains usable with the JS fallback
// when the generated wasm/ directory has not been built yet.
(function (global) {
  global.RSSLLRust = null;
  global.RSSLLRustReady = import(chrome.runtime.getURL('wasm/rssll_wasm.js'))
    .then(async function (module) {
      await module.default();
      global.RSSLLRust = module;
      global.RSSLLRustStatus = 'ready';
      return module;
    })
    .catch(function (error) {
      global.RSSLLRustStatus = 'fallback';
      console.warn('[RSS Live Links] Rust/WASM unavailable; using JavaScript core.', error);
      return null;
    });
})(window);
