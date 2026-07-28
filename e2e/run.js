import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

import { createFixture, removeFixtureDirectory } from "./mp3-fixture.js";
import { runGoldenPath } from "./golden-path.e2e.js";
import { WebDriverClient } from "./webdriver-client.js";

const fixture = createFixture();
const binaryName = process.platform === "win32" ? "vauta.exe" : "vauta";
const appBinaryPath = path.resolve("src-tauri", "target", "debug", binaryName);

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address === "object");
  await new Promise(resolve => server.close(resolve));
  return address.port;
}

async function waitForDriver(port, app) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (app.exitCode !== null) throw new Error(`Vauta exited before WebDriver was ready (${app.exitCode}).`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`);
      const status = response.ok ? await response.json() : null;
      if (status?.value?.ready) return;
    } catch {
      // The server is expected to refuse connections briefly during app startup.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("Vauta's embedded WebDriver server did not become ready.");
}

async function stopApp(app) {
  if (app.exitCode !== null) return;
  app.kill("SIGTERM");
  await Promise.race([
    new Promise(resolve => app.once("exit", resolve)),
    new Promise(resolve => setTimeout(resolve, 3_000)),
  ]);
  if (app.exitCode === null) app.kill("SIGKILL");
}

let app = null;
let browser = null;
let appOutput = "";
try {
  const port = await availablePort();
  app = spawn(appBinaryPath, [fixture.fixturePath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TAURI_WEBDRIVER_PORT: String(port),
      WDIO_EMBEDDED_SERVER: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  app.stdout.on("data", chunk => { appOutput += chunk; });
  app.stderr.on("data", chunk => { appOutput += chunk; });
  await waitForDriver(port, app);
  browser = await WebDriverClient.connect(port);

  await runGoldenPath(browser, fixture);
  console.log("✓ Vauta imported, edited, saved, and reopened an isolated MP3 without changing its audio.");
} catch (error) {
  if (appOutput.trim()) console.error(appOutput.trim());
  throw error;
} finally {
  await browser?.deleteSession().catch(() => {});
  if (app) await stopApp(app);
  removeFixtureDirectory(fixture.directory);
}
