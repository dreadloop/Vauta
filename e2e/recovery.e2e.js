import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { changeExternalArtist, edit, emit, invoke } from "./journey-helpers.js";

export async function runRecoveryPresentation(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Retain this edit");
  await emit(browser, "exit-requested", null);
  await browser.waitUntil(async () => !(await browser.attribute("#close-modal", "class")).includes("hidden"), 5000, "Quit prompt must be open before recovery");
  const blocked = { blocked: true, issues: [{ workflow: "save", message: "Synthetic retained transaction" }], omittedIssueCount: 0, recoveryDirectory: fixture.directory };
  await emit(browser, "recovery-required", blocked);
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
  await browser.click("#quit-startup-recovery");
  assert.equal(await browser.executeSync("return getComputedStyle(document.querySelector('#close-modal')).display !== 'none'"), true);
  assert.equal(await browser.executeSync("return document.querySelector('#close-save').disabled"), true);
  await browser.click("#close-cancel");
  await emit(browser, "recovery-required", { ...blocked, blocked: false, issues: [] });
  assert.equal(await browser.text('td[data-key="title"]'), "Retain this edit");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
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
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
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

export async function runAuthoritativeRecovery(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Authoritative recovery");
  const external = changeExternalArtist(fixture, fixture.fixturePath);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await invoke(browser, "set_e2e_commit_failure");
  await browser.click("#save-error-list button");
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
  await browser.waitUntil(async () => await browser.executeSync("return document.querySelector('#progress-modal').classList.contains('hidden')"), 5000, "The retry must settle before recovery");
  await browser.click("#retry-startup-recovery");
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.startupMode") === "editor", 5000, "Recovery must restore the external disk version");
  assert.deepEqual(readFileSync(fixture.fixturePath), external);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="title"]'), "Authoritative recovery");
  // A failed authoritative save must not have advanced the baseline.
  await browser.click("#save-all");
  await browser.waitUntil(async () => await browser.executeSync(`return !document.querySelector('#save-error-modal').classList.contains('hidden') && document.querySelector('#progress-modal').classList.contains('hidden') && document.querySelectorAll('#save-error-list button').length === 1`), 5000, "The new ordinary save must finish rejecting the stale baseline before retrying");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await browser.click("#save-error-list button");
  try { await browser.waitForText("#status", "Saved 1 track."); }
  catch (error) { error.message += ` (status: ${await browser.text("#status")}; errors: ${await browser.text("#save-error-list")})`; throw error; }
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Authoritative recovery");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}
