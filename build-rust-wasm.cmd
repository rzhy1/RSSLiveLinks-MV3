@echo off
setlocal
cd /d "%~dp0"

where cargo >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Rust Cargo was not found. Install the Rust stable toolchain first.
  exit /b 1
)

where rustup >nul 2>nul
if not errorlevel 1 (
  rustup target add wasm32-unknown-unknown
  if errorlevel 1 exit /b 1
)

where wasm-bindgen >nul 2>nul
if errorlevel 1 (
  echo [INFO] Installing wasm-bindgen-cli 0.2.129...
  cargo install wasm-bindgen-cli --version 0.2.129 --locked
  if errorlevel 1 exit /b 1
)

pushd rust
cargo test --workspace
if errorlevel 1 (
  popd
  exit /b 1
)
cargo build -p rssll-wasm --release --target wasm32-unknown-unknown
if errorlevel 1 (
  popd
  exit /b 1
)
popd

if not exist wasm mkdir wasm
wasm-bindgen --target web --out-dir wasm --out-name rssll_wasm rust\target\wasm32-unknown-unknown\release\rssll_wasm.wasm
if errorlevel 1 exit /b 1

where node >nul 2>nul
if errorlevel 1 (
  echo [WARN] Node.js not found; skipped generated JavaScript syntax validation.
) else (
  node --input-type=module --check < wasm\rssll_wasm.js
  if errorlevel 1 exit /b 1
)

echo.
echo [OK] Rust/WASM extension assets generated in "%CD%\wasm".
echo Reload the unpacked extension in Edge/Chrome to test the Rust core.
exit /b 0
