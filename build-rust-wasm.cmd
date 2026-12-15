@echo off
setlocal
cd /d "%~dp0"
where cargo >nul 2>nul
if errorlevel 1 ( echo [ERROR] Rust Cargo was not found. & exit /b 1 )
where wasm-bindgen >nul 2>nul
if errorlevel 1 (
  cargo install wasm-bindgen-cli --version 0.2.129 --locked
  if errorlevel 1 exit /b 1
) else (
  for /f "tokens=2" %%V in ('wasm-bindgen --version') do set WASM_BINDGEN_VERSION=%%V
  if not "%WASM_BINDGEN_VERSION%"=="0.2.129" (
    cargo install wasm-bindgen-cli --version 0.2.129 --locked --force
    if errorlevel 1 exit /b 1
  )
)
pushd rust
cargo test --locked --workspace
if errorlevel 1 ( popd & exit /b 1 )
cargo build --locked -p rssll-wasm --release --target wasm32-unknown-unknown
if errorlevel 1 ( popd & exit /b 1 )
popd
if not exist wasm mkdir wasm
wasm-bindgen --target web --out-dir wasm --out-name rssll_wasm rust\target\wasm32-unknown-unknown\release\rssll_wasm.wasm
if errorlevel 1 exit /b 1
if not exist rust\target\node-bindings mkdir rust\target\node-bindings
wasm-bindgen --target nodejs --out-dir rust\target\node-bindings --out-name rssll_wasm rust\target\wasm32-unknown-unknown\release\rssll_wasm.wasm
if errorlevel 1 exit /b 1
where node >nul 2>nul
if errorlevel 1 ( echo [ERROR] Node.js is required. & exit /b 1 )
node --input-type=module --check < wasm\rssll_wasm.js
if errorlevel 1 exit /b 1
node --test tests\wasm-core.test.js
if errorlevel 1 exit /b 1
node --test tests\feed-core-baseline.test.js
if errorlevel 1 exit /b 1
echo [OK] Rust/WASM build and Node.js parity tests passed.
exit /b 0
