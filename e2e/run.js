import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

import { runArtworkClipboardPaste, runArtworkReplacement } from "./artwork.e2e.js";
import { runBatchEditing } from "./batch-editing.e2e.js";
import { createFixture, removeFixtureDirectory } from "./mp3-fixture.js";
import { runFilenameConflict } from "./filename-conflict.e2e.js";
import { runFilenameFormatter } from "./filename-formatter.e2e.js";
import { runFind } from "./find.e2e.js";
import { createFlacFixture } from "./flac-fixture.js";
import { runGoldenPath } from "./golden-path.e2e.js";
import { runImportDetails } from "./import-details.e2e.js";
import { runMetadataLayouts } from "./metadata-layout.e2e.js";
import { createM4aFixture } from "./m4a-fixture.js";
import { runAlacSmoke } from "./m4a.e2e.js";
import { createMixedFixture } from "./mixed-fixture.js";
import { runMixedSave } from "./mixed-save.e2e.js";
import { runResponsiveToolbar } from "./toolbar.e2e.js";
import { runSelectionDrag } from "./selection-drag.e2e.js";
import { runUndoRedoSave } from "./undo-redo.e2e.js";
import { runUnsavedClose } from "./unsaved-close.e2e.js";
import { WebDriverClient } from "./webdriver-client.js";

const binaryName = process.platform === "win32" ? "vauta.exe" : "vauta";
const appBinaryPath = path.resolve("src-tauri", "target", "debug", binaryName);
const journeyFilter = process.env.VAUTA_E2E_FILTER?.trim().toLowerCase();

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

async function runJourney(name, journey, fixtureOptions, fixtureFactory = createFixture) {
  if (journeyFilter && !name.toLowerCase().includes(journeyFilter)) return;
  const fixture = fixtureFactory(fixtureOptions);
  let app = null;
  let browser = null;
  let appOutput = "";
  const port = await availablePort();
  try {
    app = spawn(appBinaryPath, fixture.fixturePaths, {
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
    await browser.activateWindow();
    await journey(browser, fixture, { app });
    console.log(`✓ ${name}`);
  } catch (error) {
    if (appOutput.trim()) console.error(appOutput.trim());
    throw error;
  } finally {
    await browser?.deleteSession().catch(() => {});
    if (app) await stopApp(app);
    removeFixtureDirectory(fixture.directory);
  }
}

async function runFormatMatrix(name, journey, fixtureOptions) {
  for (const [format, fixtureFactory] of [
    ["MP3", createFixture],
    ["M4A", createM4aFixture],
    ["FLAC", createFlacFixture],
  ]) {
    await runJourney(`[${format}] ${name}`, journey, fixtureOptions, fixtureFactory);
  }
}

await runFormatMatrix(
  "Vauta imported, edited, saved, reopened, then renamed an isolated audio file without rewriting its bytes.",
  runGoldenPath,
);
await runFormatMatrix(
  "Vauta reverted and restored replacement artwork, then saved and reopened it without changing audio.",
  runArtworkReplacement,
  { withArtwork: true },
);
await runJourney(
  "Vauta copied cover art through the native clipboard and keyboard-pasted it onto another track.",
  runArtworkClipboardPaste,
  { batchSize: 2 },
);
await runFormatMatrix(
  "Vauta undid, redid, and selectively reverted edits before reopening the isolated audio file.",
  runUndoRedoSave,
);
await runFormatMatrix(
  "Vauta rejected an occupied filename without data loss, then saved a corrected filename.",
  runFilenameConflict,
  { withFilenameConflict: true },
);
await runFormatMatrix(
  "Vauta renamed a file from tags in the formatter and kept the open editor track synchronized.",
  runFilenameFormatter,
);
await runFormatMatrix(
  "Vauta prompted before closing, respected cancellation, and discarded only after confirmation.",
  runUnsavedClose,
);
await runFormatMatrix(
  "Vauta batch-edited, copied, pasted, saved, and reopened three isolated audio files.",
  runBatchEditing,
  { batchSize: 3 },
);
await runFormatMatrix(
  "Vauta found, replaced, undid, saved, and reopened virtualized track values without replacing the cell selection.",
  runFind,
  { batchSize: 3 },
);
await runJourney(
  "Vauta kept its compact toolbar and contextual actions usable at every supported width.",
  runResponsiveToolbar,
);
await runJourney(
  "Vauta kept selection rows aligned to the cursor and clicks after drag auto-scrolling to the bottom of the list.",
  runSelectionDrag,
  { batchSize: 40 },
);
await runJourney(
  "Vauta reported unsupported files and unreadable tags without blocking supported tracks.",
  runImportDetails,
  { withImportDetails: true },
);
await runFormatMatrix(
  "Vauta switched metadata layouts, preserved hidden edits, and saved Apple Music tags without changing audio.",
  runMetadataLayouts,
  { withAppleMetadata: true },
);
await runJourney(
  "[Mixed MP3/M4A/FLAC] Vauta isolated a preparation failure, then committed all formats together without changing audio.",
  runMixedSave,
  undefined,
  createMixedFixture,
);
await runJourney(
  "[M4A/ALAC] Vauta edited, saved, and reopened ALAC metadata without changing its media payload.",
  runAlacSmoke,
  { codec: "alac" },
  createM4aFixture,
);
