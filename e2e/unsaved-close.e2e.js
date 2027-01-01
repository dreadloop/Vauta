import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { waitForDocumentEdited } from "./document-edited.js";
import { changeExternalArtist, edit, emit } from "./journey-helpers.js";

const titleSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="title"]';

async function editTitle(browser, value) {
  await browser.click(titleSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${titleSelector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(titleSelector, value);
}

async function requestAppExit(browser) {
  const closeError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("exit-requested", null)
      .then(() => done(null), error => done(String(error)));
  `);
  assert.equal(closeError, null);
}

async function waitForModalState(browser, visible) {
  await browser.waitUntil(
    async () => {
      const classes = (await browser.attribute("#close-modal", "class")).split(/\s+/);
      return classes.includes("hidden") !== visible;
    },
    15_000,
    `Expected the unsaved-changes dialog to ${visible ? "appear" : "close"}`,
  );
}

async function waitForAppExit(app) {
  if (app.exitCode === null) {
    await Promise.race([
      new Promise(resolve => app.once("exit", resolve)),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("Vauta did not exit after discarding unsaved changes.")),
        5_000,
      )),
    ]);
  }
}

// Sends the quit Apple Event that the Dock menu and Homebrew send. The process
// ID limits it to the test app, so a real Vauta session is never asked to quit.
function requestMacosQuit(app, times = 1) {
  const sent = execFileSync("osascript", ["-l", "JavaScript", "-e", `
    ObjC.import("AppKit");
    function run([pid, times]) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
      let sent = true;
      for (let count = 0; count < Number(times); count += 1) sent = app.terminate && sent;
      return sent;
    }
  `, String(app.pid), String(times)], { encoding: "utf8" });
  assert.equal(sent.trim(), "true", "macOS must deliver the quit request");
}

// Discard exits the app, which can close the driver connection before the
// click's own response arrives. Accept that only when the app then exits.
async function clickThatExits(browser, app, selector) {
  try {
    await browser.click(selector);
  } catch (error) {
    if (error?.cause?.code !== "UND_ERR_SOCKET" && error?.code !== "UND_ERR_SOCKET") throw error;
    await waitForAppExit(app);
  }
}

export async function runUnsavedClose(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "Unsaved title");

  await requestAppExit(browser);
  await waitForModalState(browser, true);
  assert.equal(await browser.text("#close-title"), "Save changes before closing?");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  assert.equal(await browser.text("#close-cancel"), "Continue editing");
  await browser.waitUntil(
    async () => await browser.executeSync("return document.activeElement?.id === 'close-save'"),
    5000,
    "Save and close must receive initial keyboard focus",
  );
  // The driver dispatches synthetic key events, which do not activate buttons.
  await browser.click("#close-cancel");
  await waitForModalState(browser, false);
  assert.equal(await browser.text(titleSelector), "Unsaved title");
  assert.equal(app.exitCode, null);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  // Save and close is the default, so Escape must be the way out that changes nothing.
  await requestAppExit(browser);
  await waitForModalState(browser, true);
  await browser.pressEscape();
  await waitForModalState(browser, false);
  assert.equal(await browser.text(titleSelector), "Unsaved title");
  assert.equal(app.exitCode, null);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  await requestAppExit(browser);
  await waitForModalState(browser, true);
  await clickThatExits(browser, app, "#close-discard");
  await waitForAppExit(app);
  assert.equal(app.exitCode, 0);

  const unchanged = fixture.read(fixture.fixturePath);
  assert.equal(unchanged.tags.TIT2, "Original title");
  assert.equal(unchanged.audioHash, fixture.audioHash);
}

export async function runCloseDuringSave(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "Saved before close");
  const delayError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke("set_e2e_save_delay", { milliseconds: 300 })
      .then(() => done(null), error => done(String(error)));
  `);
  assert.equal(delayError, null);

  await browser.click("#save-all");
  await requestAppExit(browser);
  await waitForAppExit(app);

  assert.equal(app.exitCode, 0);
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Saved before close");
  assert.equal(saved.audioHash, fixture.audioHash);
}

export async function runMacosQuit(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "Kept through quit");

  // AppKit drops a quit that arrives while it waits for an answer. Keep the editor
  // too busy to answer, so this fails every time if the unsaved edit does not
  // settle each quit natively.
  assert.equal(await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.e2eQuitRequests = 0;
    window.__TAURI__.event.listen("exit-requested", () => { window.e2eQuitRequests += 1; })
      .then(() => {
        done(null);
        setTimeout(() => { const end = Date.now() + 3000; while (Date.now() < end); }, 50);
      }, error => done(String(error)));
  `), null);
  requestMacosQuit(app, 2);
  await browser.waitUntil(
    async () => await browser.executeSync("return window.e2eQuitRequests;") === 2,
    10_000,
    "Every quit must reach the editor while edits are unsaved",
  );
  await waitForModalState(browser, true);
  requestMacosQuit(app);
  await browser.click("#close-cancel");
  await waitForModalState(browser, false);
  assert.equal(app.exitCode, null);
  assert.equal(await browser.text(titleSelector), "Kept through quit");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  requestMacosQuit(app);
  await waitForModalState(browser, true);
  await clickThatExits(browser, app, "#close-save");
  await waitForAppExit(app);
  assert.equal(app.exitCode, 0);
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Kept through quit");
  assert.equal(saved.audioHash, fixture.audioHash);
}

export async function runMacosQuitWhenClean(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  requestMacosQuit(app);
  await waitForAppExit(app);
  assert.equal(app.exitCode, 0);
}

export async function runPendingInput(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Saved while typing", false);
  await browser.pressShortcut("s");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Saved while typing");
  await edit(browser, 0, "title", "Quit while typing", false);
  await emit(browser, "exit-requested", null);
  await browser.waitUntil(async () => !(await browser.attribute("#close-modal", "class")).includes("hidden"), 5000, "Quit must resolve the active input");
  await browser.click("#close-cancel");
  assert.equal(await browser.text('td[data-key="title"]'), "Quit while typing");
  await emit(browser, "exit-requested", null);
  await browser.click("#close-save");
  await browser.waitUntil(async () => app.exitCode !== null, 5000, "Save and close must finish");
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Quit while typing");
  assert.equal(saved.audioHash, fixture.audioHash);
}

export async function runInvalidInput(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "100 tracks");
  await browser.click("#settings-action");
  await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'appleMusic'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
  await browser.click("#settings-action");
  try {
    await edit(browser, 0, "trackNumber", "invalid", false);
    await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'spotify'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
    assert.equal(await browser.executeSync("return document.querySelector('#tag-layout').value"), "appleMusic");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await browser.executeSync("const grid = document.querySelector('#grid-wrap'); grid.scrollTop = grid.scrollHeight; grid.dispatchEvent(new Event('scroll'));");
    await browser.waitUntil(async () => await browser.executeSync("return document.querySelector('#grid-wrap').scrollTop < 100"), 5000, "Invalid edit must return the viewport to its row");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await browser.pressShortcut("s");
    await browser.waitForText("#status", "Track # must be blank or a positive whole number. Entering 0 clears it.");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await emit(browser, "exit-requested", null);
    assert.equal(app.exitCode, null);
    assert.equal(await browser.executeSync("return document.querySelector('#close-modal').classList.contains('hidden')"), true);
    await browser.pressEscape();
    await edit(browser, 0, "filename", "", false);
    await browser.pressShortcut("s");
    await browser.waitForText("#status", "Filename cannot be empty.");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "");
    await browser.pressEscape();
    assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");
  } finally {
    await browser.click("#settings-action");
    await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'spotify'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
    await browser.click("#settings-action");
  }
}

export async function runAuthoritativeClose(browser, fixture, {app}) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Authoritative close");
  changeExternalArtist(fixture, fixture.fixturePath);
  await emit(browser, "exit-requested", null);
  await browser.click("#close-save");
  await browser.waitUntil(async () => await browser.executeSync('return document.querySelectorAll("#save-error-list button").length') === 1, 5000, "Save and close must expose its external-change failure before retrying");
  assert.equal(app.exitCode, null);
  await browser.click("#save-error-list button");
  await browser.waitUntil(() => app.exitCode !== null, 5000, "Resolving the failed save must complete Save and close");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Authoritative close");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}

export async function runAuthoritativeCloseDismiss(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Keep after dismissal");
  const external = changeExternalArtist(fixture, fixture.fixturePath);
  await emit(browser, "exit-requested", null);
  await browser.click("#close-save");
  await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id') === "close-save-errors", 5000, "The single-failure dialog must receive focus");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return Boolean(document.activeElement.closest("#save-error-list"))'), true, "Tab must skip the hidden bulk button");
  await browser.pressTab({ shift: true });
  assert.equal(await browser.executeSync('return document.activeElement.id'), "close-save-errors");
  await browser.click("#close-save-errors");
  await browser.waitUntil(async () => !(await browser.attribute("#close-modal", "class")).includes("hidden"), 5000, "Dismissal must re-prompt for unsaved edits");
  assert.equal(app.exitCode, null);
  assert.deepEqual(readFileSync(fixture.fixturePath), external);
  await browser.click("#close-cancel");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(await browser.text('td[data-key="title"]'), "Keep after dismissal");
  await browser.click("#save-all");
  await browser.waitUntil(async () => await browser.executeSync('return !document.querySelector("#save-error-modal").classList.contains("hidden") && document.querySelectorAll("#save-error-list button").length === 1'), 5000, "A later save must retain external-change protection");
  await browser.click("#save-error-list button");
  await browser.waitForText("#status", "Saved 1 track.");
  await waitForDocumentEdited(browser, false);
  assert.equal(app.exitCode, null, "Continue editing must cancel the old close intent");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Keep after dismissal");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}
