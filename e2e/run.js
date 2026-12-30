import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { runResourceLimits } from "./resource-limits.e2e.js";
import { runAuthoritativeRecovery, runRecoveryPresentation, runUncertainSaveRecovery } from "./recovery.e2e.js";
import { runAuthoritativeRemove, runAuthoritativeSave, runExternalChange, runMissingPeer } from "./save-failures.e2e.js";
import { runArtworkDropTarget, runMacosFileDropRouting, runFinderArtworkPaste, runBmpArtworkDrop, runArtworkClipboardPaste, runRowCopyWithCover, runArtworkReplacement, runAuthoritativeArtwork, runAuthoritativeArtworkReplacement } from "./artwork.e2e.js";
import { runBatchEditing } from "./batch-editing.e2e.js";
import { runCoverExtraction, runCoverPreview } from "./cover-preview.e2e.js";
import { createFixture, removeFixtureDirectory } from "./mp3-fixture.js";
import { runDanglingConflict, runFilenameConflict, runSwapThenSave } from "./filename-conflict.e2e.js";
import { runFilenameFormatter, runUncertainFormatterRecovery } from "./filename-formatter.e2e.js";
import { runColumnPinning } from "./column-pinning.e2e.js";
import { runFind } from "./find.e2e.js";
import { runFindEmpty } from "./find-empty.e2e.js";
import { createFlacFixture } from "./flac-fixture.js";
import { journeyFormats } from "./format-matrix.js";
import { runGoldenPath } from "./golden-path.e2e.js";
import { runImportDetails } from "./import-details.e2e.js";
import { runMetadataLayouts } from "./metadata-layout.e2e.js";
import { createM4aFixture } from "./m4a-fixture.js";
import { runAlacSmoke } from "./m4a.e2e.js";
import { createMixedFixture } from "./mixed-fixture.js";
import { runMixedSave } from "./mixed-save.e2e.js";
import { runZoom, runZoomLayout, runZoomMenuFallback } from "./zoom.e2e.js";
import { runSelectMenus } from "./select-menus.e2e.js";
import { runResponsiveToolbar } from "./toolbar.e2e.js";
import { runWindowChrome, runRecoveryChrome } from "./window-chrome.e2e.js";
import { runWindowGeometry } from "./window-geometry.e2e.js";
import { runSelectionDrag } from "./selection-drag.e2e.js";
import { runReimportUndo, runUndoRedoSave } from "./undo-redo.e2e.js";
import { runAuthoritativeClose, runAuthoritativeCloseDismiss, runCloseDuringSave, runInvalidInput, runMacosQuit, runMacosQuitWhenClean, runPendingInput, runUnsavedClose } from "./unsaved-close.e2e.js";
import { WebDriverClient } from "./webdriver-client.js";
import { runCustomLayoutGeometry } from "./custom-layout.e2e.js";
import { runWebviewFocus } from "./webview-focus.e2e.js";
import { stopApp } from "./app-process.js";

const binaryName = process.platform === "win32" ? "vauta.exe" : "vauta";
const appBinaryPath = path.resolve("src-tauri", "target", "debug", binaryName);
const journeyFilter = process.env.VAUTA_E2E_FILTER?.trim().toLowerCase();
const suiteStarted = performance.now();

// A sleeping display stops the window from taking focus and pauses
// requestAnimationFrame, which fails journeys at random. caffeinate holds a
// display-sleep assertion and exits with this process.
if (process.platform === "darwin") {
  const keepAwake = spawn("caffeinate", ["-d", "-i", "-w", String(process.pid)], { stdio: "ignore" });
  keepAwake.on("error", error => console.warn(`Could not keep the display awake: ${error.message}`));
  keepAwake.unref();
}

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

async function waitForDriver(port, app, spawnError) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (spawnError?.()) throw spawnError();
    if (app.exitCode !== null || app.signalCode !== null) throw new Error(`Vauta exited before WebDriver was ready (${app.exitCode}).`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`);
      const status = response.ok ? await response.json() : null;
      if (status?.value?.ready) return;
    } catch {
      // The server is expected to refuse connections briefly during app startup.
    }
    // Readiness usually arrives within a few hundred milliseconds of launch, and
    // every journey waits for it, so a short interval saves time on each launch.
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Vauta's embedded WebDriver server did not become ready.");
}

let completedJourneys = 0;
const failedJourneys = [];

async function runJourney(name, journey, fixtureOptions, fixtureFactory = createFixture, prepareAppData = null) {
  if (journeyFilter && !name.toLowerCase().includes(journeyFilter)) return;
  const fixture = fixtureFactory(fixtureOptions);
  const appDataDirectory = path.join(fixture.directory, "app-data");
  const started = performance.now();
  let app = null;
  let browser = null;
  let appOutput = "";
  let failed = false;
  let launchCount = 0;
  try {
    const launch = async () => {
      const port = await availablePort();
      app = spawn(appBinaryPath, fixture.fixturePaths, {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TAURI_WEBDRIVER_PORT: String(port),
          WDIO_EMBEDDED_SERVER: "true",
          VAUTA_E2E_APP_DATA_DIR: appDataDirectory,
          VAUTA_E2E_ZOOM_MENU_CASE: fixtureOptions?.zoomMenuCases?.[launchCount++] || fixtureOptions?.zoomMenuCase || "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const retainOutput = chunk => { appOutput = (appOutput + chunk).slice(-65_536); };
      app.stdout.on("data", retainOutput);
      app.stderr.on("data", retainOutput);
      let spawnError;
      app.once("error", error => { spawnError = error; });
      await waitForDriver(port, app, () => spawnError);
      browser = await WebDriverClient.connect(port);
      // Activate first so the webview can render and startup focus has a native responder.
      await browser.activateWindow();
      await browser.waitForStartup();
      assert.equal(await browser.executeSync(`
        const previous = localStorage.getItem("vauta-e2e-owner");
        localStorage.setItem("vauta-e2e-owner", arguments[0]);
        return previous;
      `, [fixture.directory]), null, "E2E webview storage must start isolated");
      await browser.installInteractionDiagnostics();
      return { app, browser };
    };
    prepareAppData?.(appDataDirectory, fixture);
    await launch();
    const restart = async () => {
      await browser?.deleteSession().catch(() => {});
      await stopApp(app);
      return launch();
    };
    const context = { get app() { return app; }, get browser() { return browser; }, appDataDirectory, restart };
    await journey(browser, fixture, context);
    completedJourneys += 1;
    console.log(`✓ ${name} (${((performance.now() - started) / 1000).toFixed(2)}s)`);
  } catch (error) {
    console.error(`✗ ${name}`);
    if (appOutput.trim()) console.error(appOutput.trim());
    if (browser) {
      try {
        console.error(`E2E interaction diagnostics: ${JSON.stringify(await browser.interactionDiagnostics())}`);
      } catch {
        console.error("E2E interaction diagnostics unavailable.");
      }
    }
    console.error(error);
    failed = true;
  } finally {
    await browser?.deleteSession().catch(() => {});
    try {
      // Preserve the fixture if termination fails: the app may still use it.
      if (app) await stopApp(app);
      removeFixtureDirectory(fixture.directory);
    } catch (error) {
      // An app that is still running could disturb the next journey, so stop here.
      throw new Error(`Could not clean up after: ${name}`, { cause: error });
    }
  }
  // Later journeys use their own app and fixture, so one run reports every failure.
  if (failed) failedJourneys.push(name);
}

async function runStartupRecovery(browser, fixture, { appDataDirectory }) {
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
  assert.equal(await browser.executeSync("return document.documentElement.dataset.startupMode;"), "recovery");
  assert.equal(await browser.executeSync("return document.querySelector('#track-count').textContent;"), "0 tracks");
  await browser.waitUntil(
    async () => await browser.executeSync("return document.activeElement?.id;") === "retry-startup-recovery",
    5_000,
    "Expected recovery to focus its primary action",
  );
  await runRecoveryChrome(browser);

  await browser.click("#retry-startup-recovery");
  let retryState;
  await browser.waitUntil(
    async () => {
      retryState = await browser.executeSync(`
        const surface = document.querySelector("#startup-recovery");
        const button = document.querySelector("#retry-startup-recovery");
        return {count: surface.dataset.retryCount, busy: button.getAttribute("aria-busy"),
          disabled: button.disabled, summary: document.querySelector("#startup-recovery-summary").textContent};
      `);
      return retryState.count === "1";
    },
    5_000,
    "Expected failed recovery retry to finish",
  ).catch(error => { throw new Error(`Recovery retry state: ${JSON.stringify(retryState)}`, {cause: error}); });
  assert.equal(await browser.executeSync("return document.documentElement.dataset.startupMode;"), "recovery");

  await browser.click("#copy-startup-recovery-details");
  await browser.waitForText("#startup-recovery-summary", "Copied recovery details.");
  const copied = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke("read_text_from_clipboard")
      .then(value => done(value), error => done(String(error)));
  `);
  assert.match(copied, /broken\.journal/);

  unlinkSync(path.join(appDataDirectory, "save-transactions", "broken.journal"));
  await browser.click("#retry-startup-recovery");
  await browser.waitUntil(
    async () => await browser.executeSync("return document.documentElement.dataset.startupMode;") === "editor",
    5_000,
    "Expected successful recovery retry to unlock the editor",
  );
  await browser.waitUntil(
    async () => await browser.executeSync("return document.activeElement?.id;") === "open-directory",
    5_000,
    "Expected recovery success to focus the editor's primary entry point",
  );
  await browser.waitForText("#track-count", "1 track");
}

async function runStartupPreparationRecovery(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  assert.equal(await browser.executeSync("return document.documentElement.dataset.startupMode;"), "editor");
  assert.equal(fixture.preparationArtifactExists(), false);
}

const fixtureFactories = { MP3: createFixture, M4A: createM4aFixture, FLAC: createFlacFixture };
const fullMatrix = process.argv.includes("--full-matrix");

async function runInFormat(format, name, journey, fixtureOptions) {
  for (const each of journeyFormats(format, fullMatrix)) {
    await runJourney(`[${each}] ${name}`, journey, fixtureOptions, fixtureFactories[each]);
  }
}

async function runFormatMatrix(name, journey, fixtureOptions) {
  await runInFormat(undefined, name, journey, fixtureOptions);
}

await runJourney(
  "Vauta opened a safe recovery screen, retried, and imported queued launch paths only after recovery succeeded.",
  runStartupRecovery,
  undefined,
  createFixture,
  appDataDirectory => {
    const directory = path.join(appDataDirectory, "save-transactions");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "broken.journal"), "{broken journal");
  },
);

await runJourney(
  "Vauta removed an exactly recorded pre-journal staging artifact before importing launch paths.",
  runStartupPreparationRecovery,
  undefined,
  createFixture,
  (appDataDirectory, fixture) => {
    const directory = path.join(appDataDirectory, "save-preparations");
    mkdirSync(directory, { recursive: true });
    const staged = path.join(fixture.directory, ".vauta-e2e.staged");
    writeFileSync(staged, "orphaned staging file");
    writeFileSync(
      path.join(directory, "orphan.preparation"),
      JSON.stringify({ staged: [staged] }),
    );
    fixture.preparationArtifactExists = () => existsSync(staged);
  },
);

await runJourney("Startup without files reports Ready.", async browser => {
  await browser.waitForText("#status", "Ready.");
  assert.equal(await browser.executeSync("return document.documentElement.dataset.startupMode;"), "editor");
}, undefined, options => {
  const fixture = createFixture(options);
  fixture.fixturePaths = [];
  return fixture;
});
await runJourney("The test webview focuses a newly inserted text input.", runWebviewFocus);
await runFormatMatrix(
  "Vauta imported, edited, saved, reopened, then renamed an isolated audio file without rewriting its bytes.",
  runGoldenPath,
);
await runFormatMatrix(
  "Vauta reverted and restored replacement artwork, then saved and reopened it without changing audio.",
  runArtworkReplacement,
  { withArtwork: true },
);
await runInFormat("M4A",
  "Vauta previewed the full-quality cover, including unsaved replacement artwork, and closed it by button, Escape, and backdrop.",
  runCoverPreview,
);
await runFormatMatrix(
  "Vauta saved the embedded cover unchanged from the context menu and the preview, and reported cancelled and failed exports.",
  runCoverExtraction,
  { withArtwork: true },
);
await runJourney(
  "Vauta copied cover art through the native clipboard and keyboard-pasted it onto another track.",
  runArtworkClipboardPaste,
  { batchSize: 2 },
);
if (process.platform === "darwin") {
  await runJourney(
    "Vauta copied a row with its cover, pasted both onto another track's row or Art cell as one undo step, and saved them without changing audio.",
    runRowCopyWithCover,
    { batchSize: 2 },
  );
}
if (process.platform === "darwin") {
  await runInFormat("FLAC", "Vauta pasted the Finder artwork file instead of its icon and rejected invalid file copies.", runFinderArtworkPaste);
}
await runJourney("Vauta dropped BMP artwork, saved a normalized cover, and reopened it without changing audio.", runBmpArtworkDrop);
await runJourney("Vauta highlighted the exact artwork drop target across native resize, zoom, and row edges, then saved only the release row.", runArtworkDropTarget, { batchSize: 6 });
if (process.platform === "darwin") await runJourney("Vauta routed macOS browser drops to artwork or audio imports, including folders, without importing image files.", runMacosFileDropRouting, {batchSize: 6});
await runInFormat("MP3",
  "Vauta undid, redid, and selectively reverted edits before reopening the isolated audio file.",
  runUndoRedoSave,
);
await runInFormat("M4A",
  "Vauta rejected an occupied filename without data loss, then saved a corrected filename.",
  runFilenameConflict,
  { withFilenameConflict: true },
);
await runInFormat("FLAC",
  "Vauta renamed a file from tags in the formatter and kept the open editor track synchronized.",
  runFilenameFormatter,
);
await runInFormat("M4A",
  "Vauta prompted before closing, respected cancellation, and discarded only after confirmation.",
  runUnsavedClose,
);
await runJourney(
  "Vauta deferred a native close request until an in-flight save committed.",
  runCloseDuringSave,
);
if (process.platform === "darwin") {
  await runJourney("[macOS quit] A quit from the Dock or another app prompted for unsaved edits, kept them on cancel, and saved them before quitting.", runMacosQuit);
  await runJourney("[macOS quit] A quit from the Dock or another app closed an unchanged editor at once.", runMacosQuitWhenClean);
}
await runInFormat("FLAC",
  "Vauta batch-edited, copied, pasted, saved, and reopened three isolated audio files.",
  runBatchEditing,
  { batchSize: 3 },
);
await runInFormat("M4A",
  "Vauta found, replaced, undid, saved, and reopened virtualized track values without replacing the cell selection.",
  runFind,
  { batchSize: 3 },
);
await runJourney(
  "[Mixed MP3/M4A/FLAC] Vauta filled empty Genre fields, undid, redid, and saved without changing audio.",
  runFindEmpty,
  undefined,
  createMixedFixture,
);
await runJourney(
  "Vauta kept its compact toolbar and contextual actions usable at every supported width.",
  runResponsiveToolbar,
);
await runJourney(
  "Vauta aligned each drop-down menu with its field at every zoom in normal and minimum-size windows, and closed only the menu on Escape or an outside press.",
  runSelectMenus,
  { batchSize: 6 },
);
await runJourney(
  "Vauta pinned Title or Filename at the grid's edge while it scrolled sideways, and Arrow keys revealed columns beside it.",
  runColumnPinning,
  { batchSize: 3 },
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
await runJourney(
  "Vauta kept the Lyrics editor visible at the grid's bottom and beside a pinned column, and fit the Custom layout dialog at 150% zoom.",
  runCustomLayoutGeometry,
  { batchSize: 30 },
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

await runInFormat("FLAC", "Save and Quit include unfinished cell input.", runPendingInput);
await runInFormat("MP3", "[Resource limits] Oversized paste and typed input preserve pending edits, Undo, and audio bytes.", runResourceLimits);
await runInFormat("M4A", "Filename swaps preserve subsequent save authorization.", runSwapThenSave, { batchSize: 2 });
await runInFormat("FLAC", "A missing source does not block a healthy peer.", runMissingPeer, { batchSize: 2 });
await runInFormat("M4A", "External metadata changes require reopening while healthy peers save.", runExternalChange, { batchSize: 2 });
await runInFormat("MP3", "[Authoritative] Explicit per-file and bulk retries retain other failures and reject repeated changes.", runAuthoritativeSave, { batchSize: 5 });
await runFormatMatrix("[Authoritative] Externally removed artwork clears after an explicit retry.", runAuthoritativeArtwork, { withArtwork: true });
await runFormatMatrix("[Authoritative] Different external artwork reloads after an explicit retry.", runAuthoritativeArtworkReplacement, { withArtwork: true });
await runJourney("[Authoritative] Explicit retry completes Save and close.", runAuthoritativeClose);
await runJourney("[Authoritative] Dismissing Save and close failures prompts again and preserves edits.", runAuthoritativeCloseDismiss);
await runJourney("[Authoritative] Explicit retry completes Save and remove.", runAuthoritativeRemove);
await runJourney("[Authoritative] Uncertain commit recovery preserves edits and requires a new explicit retry.", runAuthoritativeRecovery);
if (process.platform !== "win32") {
  await runInFormat("MP3", "Dangling destinations do not abort healthy peers.", runDanglingConflict, { batchSize: 2 });
}
await runJourney("Removal Undo and Redo preserve a reimported file.", runReimportUndo);

await runJourney("Runtime recovery retains edits and keeps the quit confirmation visible.", runRecoveryPresentation);
await runJourney("Invalid input blocks Save and Quit without discarding the input.", runInvalidInput, { batchSize: 100 });
for (const restoring of [false, true]) {
  await runJourney(`Startup preserves a restored original (${restoring ? "restoration phase" : "legacy ambiguity"}).`,
    async (browser, fixture, { appDataDirectory }) => {
      if (restoring) {
        await browser.waitForText("#track-count", "1 track");
      } else {
        await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
        assert.equal(existsSync(path.join(appDataDirectory, "save-transactions", "restored.journal")), true);
      }
      assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
      assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");
    }, undefined, createFixture, (appDataDirectory, fixture) => {
      const directory = path.join(appDataDirectory, "save-transactions");
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "restored.journal"), JSON.stringify({ entries: [{
        original: fixture.fixturePath, target: fixture.fixturePath,
        staged: path.join(fixture.directory, ".vauta-restored.staged"),
        backup: path.join(fixture.directory, ".vauta-restored.backup"),
      }] }));
      writeFileSync(path.join(directory, "restored.installing"), "");
      if (restoring) writeFileSync(path.join(directory, "restored.restoring"), "");
    });
}

await runInFormat("FLAC", "Uncertain commit recovery restores swap identities before editing resumes.", runUncertainSaveRecovery, { batchSize: 2 });
await runJourney("Uncertain ordinary rename recovery retains edits and save authorization.", runUncertainSaveRecovery);
await runJourney("Uncertain formatter commit recovery restores the retained editing session.", runUncertainFormatterRecovery);

await runJourney("[Window chrome] Native controls align across zoom and Open returns to the left edge in fullscreen", runWindowChrome);
await runJourney("[Window geometry] The editor window reopens at its saved size, position, and maximized state", runWindowGeometry, {batchSize: 2});
await runJourney("[Zoom] Shared controls, native shortcuts, and persisted application zoom", runZoom, {batchSize: 6, zoomMenuCase: "localized"});
await runJourney("[Zoom] Layouts remain reachable across zoom, themes, and tag layouts", runZoomLayout, {batchSize: 80, zoomMenuCase: "missing"});
await runJourney("[Zoom] Divergent native titles and unavailable menus preserve startup and zoom controls", runZoomMenuFallback, {zoomMenuCases: ["divergent", "unavailable"]});

assert(completedJourneys + failedJourneys.length > 0, `No E2E journeys matched ${JSON.stringify(journeyFilter)}.`);
console.log(`Completed ${completedJourneys} E2E journeys${fullMatrix ? " across the full format matrix" : ""} in ${((performance.now() - suiteStarted) / 1000).toFixed(2)}s.`);
if (failedJourneys.length) {
  console.error(`${failedJourneys.length} E2E journeys failed:\n${failedJourneys.map(name => `✗ ${name}`).join("\n")}`);
  process.exitCode = 1;
}
