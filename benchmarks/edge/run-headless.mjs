import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { writeFile } from "node:fs/promises";

const server = spawn("python3", ["-m", "http.server", "8765", "--bind", "127.0.0.1"], { stdio: "ignore" });
let browser;
try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { const response = await fetch("http://127.0.0.1:8765/benchmarks/edge/"); if (response.ok) { ready = true; break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!ready) throw new Error("Local benchmark server did not start");
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:8765/benchmarks/edge/", { waitUntil: "networkidle" });
  await page.locator("#run").click();
  await page.waitForFunction(() => {
    const value = document.querySelector("#status")?.textContent || "";
    return value.includes('"benchmark"') || value.includes("基准失败");
  }, null, { timeout: 120000 });
  const raw = await page.locator("#status").innerText();
  if (raw.includes("基准失败")) throw new Error(raw);
  if (errors.length) throw new Error("Browser errors: " + errors.join("; "));
  const result = JSON.parse(raw);
  if (result.fixture_checks.some(item => item.status !== "pass")) throw new Error("Fixture parity failed");
  await writeFile("edge-ci-results.json", JSON.stringify(result, null, 2) + "\n");
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} finally {
  if (browser) await browser.close();
  server.kill();
}