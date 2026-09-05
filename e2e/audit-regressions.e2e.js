import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";

async function edit(browser, row, key, value, commit = true) {
  const selector = `tr[data-row="${row}"] td[data-key="${key}"]`;
  await browser.click(selector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${selector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  if (commit) await browser.pressEnter();
}
async function emit(browser, event, payload) {
  const error = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit(arguments[0], arguments[1]).then(() => done(null), error => done(String(error)));
  `, [event, payload]);
  assert.equal(error, null);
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

export async function runSwapThenSave(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  const [a, b] = fixture.fixturePaths;
  const before = fixture.fixturePaths.map(file => readFileSync(file));
  await edit(browser, 0, "filename", path.parse(b).name);
  await edit(browser, 1, "filename", path.parse(a).name);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 2 tracks.");
  assert.deepEqual(readFileSync(a), before[1]);
  assert.deepEqual(readFileSync(b), before[0]);
  await edit(browser, 0, "title", "Still authorized");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(b).tags.TIT2, "Still authorized");
  assert.equal(fixture.read(b).audioHash, fixture.audioHash);
}

export async function runMissingPeer(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  await edit(browser, 0, "title", "Healthy saved");
  await edit(browser, 1, "title", "Missing unsaved");
  unlinkSync(fixture.fixturePaths[1]);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 1 failed.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Healthy saved");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  assert.equal(existsSync(fixture.fixturePaths[1]), false);
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
}

export async function runReimportUndo(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await browser.click('td[data-key="title"]');
  await browser.click("#remove-rows");
  await browser.waitForText("#track-count", "0 tracks");
  await emit(browser, "open-paths", [fixture.fixturePath]);
  await browser.waitForText("#track-count", "1 track");
  await browser.click("#undo-action");
  await browser.waitForText("#status", "Undid removal; kept 1 track already open.");
  assert.equal(await browser.text("#track-count"), "1 track");
  await browser.click("#redo-action");
  assert.equal(await browser.text("#track-count"), "1 track");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}

export async function runRecoveryPresentation(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Retain this edit");
  const blocked = { blocked: true, issues: [{ workflow: "save", message: "Synthetic retained transaction" }], omittedIssueCount: 0, recoveryDirectory: fixture.directory };
  await emit(browser, "recovery-required", blocked);
  await browser.waitForText("#startup-recovery-summary", "One recovery problem still needs attention.");
  await browser.click("#quit-startup-recovery");
  assert.equal(await browser.executeSync("return getComputedStyle(document.querySelector('#close-modal')).display !== 'none'"), true);
  assert.equal(await browser.executeSync("return document.querySelector('#close-save').disabled"), true);
  await browser.click("#close-cancel");
  await emit(browser, "recovery-required", { ...blocked, blocked: false, issues: [] });
  assert.equal(await browser.text('td[data-key="title"]'), "Retain this edit");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}

export async function runInvalidInput(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await browser.click("#settings-action");
  await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'appleMusic'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
  await browser.click("#close-settings");
  try {
    await edit(browser, 0, "trackNumber", "invalid", false);
    await browser.pressShortcut("s");
    await browser.waitForText("#status", "Track # must be blank or a positive whole number.");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await emit(browser, "exit-requested", null);
    assert.equal(app.exitCode, null);
    assert.equal(await browser.executeSync("return document.querySelector('#close-modal').classList.contains('hidden')"), true);
    await browser.pressEscape();
    assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");
  } finally {
    await browser.click("#settings-action");
    await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'spotify'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
    await browser.click("#close-settings");
  }
}
