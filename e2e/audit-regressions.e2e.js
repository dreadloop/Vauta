import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { waitForDocumentEdited } from "./document-edited.js";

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
  await waitForDocumentEdited(browser, true);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Healthy saved");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  assert.equal(existsSync(fixture.fixturePaths[1]), false);
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
}

export async function runExternalChange(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  await edit(browser, 0, "title", "Pending title");
  await edit(browser, 1, "title", "Healthy title");
  const bytes = readFileSync(fixture.fixturePath);
  const artist = bytes.indexOf(Buffer.from("Original artist"));
  assert(artist >= 0);
  Buffer.from("External artist").copy(bytes, artist);
  writeFileSync(fixture.fixturePath, bytes);
  // Force a deterministic fingerprint change even on coarse timestamp filesystems.
  const later = new Date(Date.now() + 2000);
  utimesSync(fixture.fixturePath, later, later);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 1 failed.");
  assert.match(await browser.text("#save-error-list"), /remove and reopen/);
  assert.deepEqual(readFileSync(fixture.fixturePath), bytes);
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1, "External artist");
  assert.equal(fixture.read(fixture.fixturePaths[1]).tags.TIT2, "Healthy title");
  fixture.fixturePaths.forEach((file, index) => assert.equal(fixture.read(file).audioHash, fixture.trackFixtures[index].audioHash));
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.click("#remove-rows");
  await browser.click("#confirm-remove");
  await browser.waitForText("#track-count", "1 track");
  await emit(browser, "open-paths", [fixture.fixturePath]);
  await browser.waitForText("#track-count", "2 tracks");
  assert.equal(await browser.text('tr[data-row="1"] td[data-key="artist"]'), "External artist");
  await edit(browser, 1, "title", "Reopened title");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1, "External artist");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Reopened title");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}

export async function runDanglingConflict(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  const destination = path.join(fixture.directory, `Dangling.${fixture.extension}`);
  symlinkSync(path.join(fixture.directory, "missing"), destination);
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "filename", "Dangling");
  await edit(browser, 1, "title", "Healthy peer");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 1 failed.");
  assert.match(await browser.text("#save-error-list"), /already exists/);
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  assert.equal(fixture.read(fixture.fixturePaths[1]).tags.TIT2, "Healthy peer");
  fixture.fixturePaths.forEach((file, index) => assert.equal(fixture.read(file).audioHash, fixture.trackFixtures[index].audioHash));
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
  await emit(browser, "exit-requested", null);
  await browser.waitUntil(async () => !(await browser.attribute("#close-modal", "class")).includes("hidden"), 5000, "Quit prompt must be open before recovery");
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
  await browser.waitForText("#track-count", "100 tracks");
  await browser.click("#settings-action");
  await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'appleMusic'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
  await browser.click("#close-settings");
  try {
    await edit(browser, 0, "trackNumber", "invalid", false);
    await browser.executeSync(`const layout = document.querySelector('#tag-layout'); layout.value = 'spotify'; layout.dispatchEvent(new Event('change', { bubbles: true }));`);
    assert.equal(await browser.executeSync("return document.querySelector('#tag-layout').value"), "appleMusic");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await browser.executeSync("const grid = document.querySelector('#grid-wrap'); grid.scrollTop = grid.scrollHeight; grid.dispatchEvent(new Event('scroll'));");
    await browser.waitUntil(async () => await browser.executeSync("return document.querySelector('#grid-wrap').scrollTop < 100"), 5000, "Invalid edit must return the viewport to its row");
    assert.equal(await browser.executeSync("return document.querySelector('td input').value"), "invalid");
    await browser.pressShortcut("s");
    await browser.waitForText("#status", "Track # must be blank or a positive whole number.");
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
    await browser.click("#close-settings");
  }
}

async function invoke(browser, command, args = {}) {
  const result = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke(arguments[0], arguments[1]).then(value => done({ value }), error => done({ error: String(error) }));
  `, [command, args]);
  assert.equal(result.error, undefined, result.error);
  return result.value;
}

export async function runUncertainSaveRecovery(browser, fixture) {
  const count = fixture.fixturePaths.length;
  await browser.waitForText("#track-count", count === 1 ? "1 track" : `${count} tracks`);
  const originals = fixture.fixturePaths;
  const before = originals.map(file => readFileSync(file));
  const hashes = originals.map(file => fixture.read(file).audioHash);
  const targets = count === 1 ? [path.join(fixture.directory, `Recovered${path.extname(originals[0])}`)] : [...originals].reverse();
  for (let row = 0; row < count; row++) {
    await edit(browser, row, "filename", path.parse(targets[row]).name);
    await edit(browser, row, "title", `Pending title ${row}`);
  }
  await invoke(browser, "set_e2e_commit_failure");
  await browser.click("#save-all");
  await browser.waitForText("#startup-recovery-summary", "One recovery problem still needs attention.");
  await browser.waitUntil(async () => await browser.executeSync("return document.querySelector('#progress-modal').classList.contains('hidden')"), 5000, "Failed save must finish before retry");
  assert.equal(fixture.read(targets[0]).tags.TIT2, "Pending title 0", "Injected failure must occur after installation");
  await browser.click("#retry-startup-recovery");
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.startupMode") === "editor", 5000, "Recovery must finish rollback before unlocking");
  for (let i = 0; i < count; i++) assert.deepEqual(readFileSync(originals[i]), before[i], "Rollback must restore each original identity and all bytes");
  await browser.waitForText("#dirty-count", count === 1 ? "1 unsaved track" : `${count} unsaved tracks`);
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="title"]'), "Pending title 0");
  await browser.click("#save-all");
  await browser.waitForText("#status", `Saved ${count} track${count === 1 ? "" : "s"}.`);
  for (let i = 0; i < count; i++) {
    assert.equal(fixture.read(targets[i]).tags.TIT2, `Pending title ${i}`);
    assert.equal(fixture.read(targets[i]).audioHash, hashes[i]);
  }
  await edit(browser, 0, "title", "Authorized after recovery");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await browser.waitUntil(async () => fixture.read(targets[0]).tags.TIT2 === "Authorized after recovery", 5000, "Second save must finish writing the authorized recovered target");
  assert.equal(fixture.read(targets[0]).tags.TIT2, "Authorized after recovery");
  assert.equal(fixture.read(targets[0]).audioHash, hashes[0]);
}

export async function runUncertainFormatterRecovery(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "artist", "Retained artist");
  const plan = await invoke(browser, "plan_filename_renames", { paths: fixture.fixturePaths, scheme: "{Title}", jobId: "uncertain-formatter" });
  assert.equal(plan.readyCount, 1);
  await invoke(browser, "set_e2e_commit_failure");
  const result = await invoke(browser, "apply_filename_rename_plan", { planId: plan.planId });
  assert.equal(result.renamed.length, 0); assert.equal(result.failed.length, 1);
  await browser.waitForText("#startup-recovery-summary", "One recovery problem still needs attention.");
  await browser.click("#retry-startup-recovery");
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.startupMode") === "editor", 5000, "Formatter recovery must restore the retained path");
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(await browser.text('td[data-key="artist"]'), "Retained artist");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1, "Retained artist");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}
