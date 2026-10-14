import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { dropArtwork } from "./artwork.e2e.js";
import { createFixture, removeFixtureDirectory } from "./mp3-fixture.js";
import { createM4aFixture } from "./m4a-fixture.js";
import { createFlacFixture } from "./flac-fixture.js";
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

export async function runResourceLimits(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "artist", "Pending artist");
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.executeSync(`
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      types: ["text/plain"], getData: () => "x".repeat(65537)
    } });
    document.querySelector("#grid-wrap").dispatchEvent(event);
  `);
  await browser.waitForText("#status", "A tag field is too long. This change was not applied.");
  await browser.click("#import-details");
  await browser.waitForText("#import-details-title", "Error details");
  assert.match(await browser.text("#not-loaded-list .import-issue-reason"), /Limit: 65,536 UTF-16 code units\./);
  await browser.pressEscape();

  assert.equal(await browser.text('tr[data-row="0"] td[data-key="title"]'), "Original title");
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="artist"]'), "Pending artist");
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.pressEnter();
  await browser.waitForElement('tr[data-row="0"] td[data-key="title"] input');
  await browser.executeSync(`
    const input = document.querySelector('tr[data-row="0"] td[data-key="title"] input');
    input.value = "x".repeat(65537);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  await browser.pressEnter();
  await browser.waitUntil(async () => await browser.attribute('td.cell input', 'aria-invalid') === 'true', 5000, 'Rejected typed input must remain open');
  assert.equal(await browser.executeSync('return document.querySelector("td.cell input").value.length'), 65537);
  await browser.pressShortcut("s");
  assert.equal(await browser.executeSync('return document.querySelector("td.cell input").value.length'), 65537);
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.pressEscape();
  await browser.waitForText('tr[data-row="0"] td[data-key="title"]', "Original title");
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="artist"]'), "Pending artist");
  await browser.click("#undo-action");
  await browser.waitForText('tr[data-row="0"] td[data-key="artist"]', "Original artist");
  await browser.click("#redo-action");
  await browser.waitForText('tr[data-row="0"] td[data-key="artist"]', "Pending artist");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Original title");
  assert.equal(saved.tags.TPE1, "Pending artist");
  assert.equal(saved.audioHash, fixture.audioHash);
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
  await browser.waitForText("#status", "Saved 1 track; 1 file remains unsaved.");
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
  await browser.waitForText("#status", "Saved 1 track; 1 file remains unsaved.");
  assert.match(await browser.text("#save-error-list"), /Remove and reopen/);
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
  await browser.waitForText("#status", "Saved 1 track; 1 file remains unsaved.");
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
  await browser.waitForText("#status", "Undid removal. Skipped restoring 1 track already open.");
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

export async function runUncertainFormatterRecovery(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "artist", "Retained artist");
  const plan = await invoke(browser, "plan_filename_renames", { paths: fixture.fixturePaths, scheme: "{Title}", jobId: "uncertain-formatter" });
  assert.equal(plan.readyCount, 1);
  await invoke(browser, "set_e2e_commit_failure");
  const result = await invoke(browser, "apply_filename_rename_plan", { planId: plan.planId });
  assert.equal(result.renamed.length, 0); assert.equal(result.failed.length, 1);
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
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

let externalWriteSequence = 0;
function changeExternalArtist(fixture, file, fill = "E") {
  const artist = fixture.read(file).tags.TPE1;
  const bytes = readFileSync(file);
  const offset = bytes.indexOf(Buffer.from(artist));
  assert(offset >= 0);
  Buffer.from(fill.repeat(Buffer.byteLength(artist))).copy(bytes, offset);
  writeFileSync(file, bytes);
  const modified = new Date(Date.now() + 2000 + (++externalWriteSequence) * 1000);
  utimesSync(file, modified, modified);
  return bytes;
}

async function assertSaveDialogLayout(browser, fixture, name) {
  if (process.platform !== "darwin") return;
  await invoke(browser, "set_e2e_zoom_window_size", {width: 760, height: 480});
  const directory = process.env.VAUTA_E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR) : path.join(fixture.directory, "save-dialog-qa");
  mkdirSync(directory, {recursive: true});
  for (const theme of ["light", "dark"]) {
    await browser.executeSync('const control = document.querySelector(`#dark-mode input[value="${arguments[0]}"]`); control.checked = true; control.dispatchEvent(new Event("change", {bubbles:true}));', [theme]);
    const error = await browser.executeAsync(`const done = arguments[arguments.length - 1]; window.__TAURI__.core.invoke("set_zoom", {percent: 150}).then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));`);
    assert.equal(error, null);
    const geometry = await browser.executeSync(`
      const rect = document.querySelector('#save-error-modal .modal-card').getBoundingClientRect();
      const list = document.querySelector('#save-error-list');
      return {left:rect.left, right:rect.right, top:rect.top, bottom:rect.bottom, width:innerWidth, height:innerHeight, listHeight:list.clientHeight, scrollWidth:list.scrollWidth, clientWidth:list.clientWidth};
    `);
    await browser.executeSync('document.querySelector("#save-error-modal .modal-card").scrollTop = 0');
    const data = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(directory, `${name}-${theme}.png`), Buffer.from(data, "base64"));
    await browser.executeSync('const card = document.querySelector("#save-error-modal .modal-card"); card.scrollTop = card.scrollHeight;');
    const actions = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(directory, `${name}-${theme}-actions.png`), Buffer.from(actions, "base64"));
    assert.equal(await browser.executeSync('const button = document.querySelector("#save-vauta-values-all"); const r = button.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === button'), true, "The bulk action must remain reachable by scrolling");
    assert(geometry.left >= 0 && geometry.right <= geometry.width && geometry.top >= 0 && geometry.bottom <= geometry.height && geometry.scrollWidth <= geometry.clientWidth + 1 && geometry.listHeight >= 60, `The error dialog and long messages must fit: ${JSON.stringify(geometry)}`);
  }
  await browser.executeAsync(`const done = arguments[arguments.length - 1]; window.__TAURI__.core.invoke("set_zoom", {percent: 100}).then(() => done(null), error => done(String(error)));`);
  await invoke(browser, "set_e2e_zoom_window_size", {width: 1240, height: 720});
}

export async function runAuthoritativeSave(browser, fixture) {
  await browser.waitForText("#track-count", "5 tracks");
  const [a, b, c, healthy, missing] = fixture.fixturePaths;
  const retrySelector = `#save-error-list button[data-track-id="${await browser.attribute('tr[data-row="0"]', "data-track-id")}"]`;
  const originals = fixture.fixturePaths.map(file => fixture.read(file));
  for (let row = 0; row < 5; row++) await edit(browser, row, "title", `Vauta title ${row}`);
  changeExternalArtist(fixture, a);
  changeExternalArtist(fixture, b);
  changeExternalArtist(fixture, c);
  unlinkSync(missing);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 4 files remain unsaved.");
  await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id') === "close-save-errors", 5000, "The error dialog must focus Close after its scheduled frame");
  assert.equal(await browser.executeSync('return document.querySelectorAll("#save-error-list button").length'), 3);
  assert.equal(await browser.attribute("#save-error-modal", "aria-describedby"), "save-error-summary save-overwrite-warning");
  assert.equal(await browser.text("#save-vauta-values-all"), "Save Vauta values for all 3 files");
  // Tab reaches each retry and the missing file's diagnostic before the
  // bulk action and Close.
  await browser.pressTab();
  assert.equal(await browser.executeSync('return Boolean(document.activeElement.closest("#save-error-list"))'), true);
  for (let retry = 0; retry < 3; retry++) await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.tagName'), "SUMMARY", "Missing-file diagnostics are keyboard accessible");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "save-vauta-values-all");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "close-save-errors");
  const healthyBytes = readFileSync(healthy);
  // Every retry accepts only the revision previously reported to the dialog.
  const changedAgain = changeExternalArtist(fixture, a, "F");
  await browser.click(retrySelector);
  await browser.waitForText("#status", "Saved 0 tracks; 4 files remain unsaved.");
  assert.deepEqual(readFileSync(a), changedAgain);
  // Exercise long-content layout without changing the values the retry submits.
  if (fixture.extension === "mp3") {
    await browser.executeSync('document.querySelector("#save-error-list li span").textContent += arguments[0]', [" LongFilename".repeat(20)]);
    await assertSaveDialogLayout(browser, fixture, "multiple-failures");
  }
  await browser.click(retrySelector);
  await browser.waitForText("#status", "Saved 1 track; 3 files remain unsaved.");
  assert.equal(fixture.read(a).tags.TPE1, originals[0].tags.TPE1);
  assert.equal(fixture.read(a).tags.TIT2, "Vauta title 0");
  assert.equal(await browser.text("#save-vauta-values-all"), "Save Vauta values for all 2 files");
  await browser.click("#save-vauta-values-all");
  await browser.waitForText("#status", "Saved 2 tracks; 1 file remains unsaved.");
  assert.equal(await browser.executeSync('return document.querySelectorAll("#save-error-list button").length'), 0);
  assert.equal(await browser.attribute("#save-error-modal", "aria-describedby"), "save-error-summary");
  assert.match(await browser.text("#save-error-list"), /could not find imported file/i);
  await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id') === "close-save-errors", 5000, "Close must receive focus for the non-retryable failure");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.tagName'), "SUMMARY");
  // The driver dispatches untrusted key events, which cannot activate a
  // browser's native summary disclosure. Tab reachability is checked above.
  await browser.click("#save-error-list .error-diagnostic summary");
  assert.equal(await browser.executeSync('return document.querySelector("#save-error-list .error-diagnostic").open'), true);
  assert.match(await browser.text("#save-error-list .error-diagnostic p"), /Could not find imported file/);
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "close-save-errors");
  [a,b,c,healthy].forEach((file, index) => {
    const result = fixture.read(file);
    assert.equal(result.tags.TIT2, `Vauta title ${index}`);
    assert.equal(result.tags.TPE1, originals[index].tags.TPE1);
    assert.equal(result.audioHash, originals[index].audioHash);
  });
  assert.deepEqual(readFileSync(healthy), healthyBytes, "A successfully saved peer must not be rewritten by retries");
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
}

export async function runAuthoritativeArtwork(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const selector = 'tr[data-row="0"] td[data-key="coverPath"]';
  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath, selector);
    await browser.waitForText("#dirty-count", "1 unsaved track");
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");
    await browser.waitForText("#dirty-count", "0 unsaved tracks");
  }
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0)', [selector]), 15000, "Original artwork must be visible before the external replacement");
  const factories = {mp3: createFixture, m4a: createM4aFixture, flac: createFlacFixture};
  const external = factories[fixture.extension]();
  try {
    assert.equal(external.read(external.fixturePath).audioHash, fixture.read(fixture.fixturePath).audioHash);
    copyFileSync(external.fixturePath, fixture.fixturePath);
    if (fixture.extension === "flac") {
      // The base FLAC fixture includes two pictures even without withArtwork.
      const contents = readFileSync(fixture.fixturePath);
      const blocks = [];
      let offset = 4, last = false;
      while (!last) {
        const type = contents[offset] & 0x7f;
        last = Boolean(contents[offset] & 0x80);
        const length = contents.readUIntBE(offset + 1, 3);
        if (type !== 6) {
          const block = Buffer.from(contents.subarray(offset, offset + 4 + length));
          block[0] = type;
          blocks.push(block);
        }
        offset += 4 + length;
      }
      blocks.at(-1)[0] |= 0x80;
      writeFileSync(fixture.fixturePath, Buffer.concat([contents.subarray(0, 4), ...blocks, contents.subarray(offset)]));
    }
  } finally { removeFixtureDirectory(external.directory); }
  await edit(browser, 0, "title", "Keep Vauta text");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).artwork.length, 0);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Keep Vauta text");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  await browser.waitUntil(async () => await browser.executeSync('const cell = document.querySelector(arguments[0]); return !cell.querySelector("img") && cell.querySelector(".cover-placeholder")?.getAttribute("aria-label") === "No artwork"', [selector]), 5000, "Vauta must stop displaying externally removed artwork");
  await waitForDocumentEdited(browser, false);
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

export async function runAuthoritativeArtworkReplacement(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const selector = 'tr[data-row="0"] td[data-key="coverPath"]';
  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath, selector);
    await browser.waitForText("#dirty-count", "1 unsaved track");
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");
    await browser.waitForText("#dirty-count", "0 unsaved tracks");
    await waitForDocumentEdited(browser, false);
  }
  const original = readFileSync(fixture.fixturePath);
  const originalHashes = fixture.read(fixture.fixturePath).artwork.map(picture => picture.hash);
  // Prepare a valid replacement with Vauta's writer, then reopen the original.
  // The later external copy therefore changes artwork without changing audio.
  await dropArtwork(browser, fixture.replacementArtworkPath, selector);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await waitForDocumentEdited(browser, true);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await browser.waitForText("#dirty-count", "0 unsaved tracks");
  await waitForDocumentEdited(browser, false);
  const replacement = readFileSync(fixture.fixturePath);
  const replacementHashes = fixture.read(fixture.fixturePath).artwork.map(picture => picture.hash);
  assert.notDeepEqual(replacementHashes, originalHashes);
  writeFileSync(fixture.fixturePath, original);
  await browser.click(selector);
  await browser.click("#remove-rows");
  await browser.waitForText("#track-count", "0 tracks");
  await emit(browser, "open-paths", [fixture.fixturePath]);
  await browser.waitForText("#track-count", "1 track");
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0)', [selector]), 15000, "The reopened original artwork must be visible");
  const originalPreview = await browser.attribute(`${selector} img`, "src");
  writeFileSync(fixture.fixturePath, replacement);
  const later = new Date(Date.now() + 5000);
  utimesSync(fixture.fixturePath, later, later);
  await edit(browser, 0, "title", "Keep text with new disk artwork");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#status", "Saved 1 track.");
  const result = fixture.read(fixture.fixturePath);
  assert.deepEqual(result.artwork.map(picture => picture.hash), replacementHashes);
  assert.equal(result.tags.TIT2, "Keep text with new disk artwork");
  assert.equal(result.audioHash, fixture.audioHash);
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0 && image.getAttribute("src") !== arguments[1])', [selector, originalPreview]), 15000, "Vauta must load the replacement disk artwork into its preview");
  await waitForDocumentEdited(browser, false);
}

export async function runAuthoritativeRemove(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Authoritative remove");
  changeExternalArtist(fixture, fixture.fixturePath);
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.click("#remove-rows");
  await browser.click("#save-and-remove");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#track-count", "0 tracks");
  await browser.waitForText("#status", "Removed 1 track from the list.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Authoritative remove");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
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
