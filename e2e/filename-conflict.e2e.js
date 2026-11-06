import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { waitForDocumentEdited } from "./document-edited.js";
import { edit } from "./journey-helpers.js";

const filenameSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="filename"]';

async function editFilename(browser, value) {
  await browser.click(filenameSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${filenameSelector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(filenameSelector, value);
}

async function reopenTrack(browser, filePath) {
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", [arguments[0]])
      .then(() => done(null), error => done(String(error)));
  `, [filePath]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "1 track");
}

export async function runFilenameConflict(browser, fixture) {
  const resolvedPath = path.join(fixture.directory, `Available Track.${fixture.extension}`);
  await browser.waitForText("#track-count", "1 track");
  await editFilename(browser, "Existing Track");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 file remains unsaved.");
  await waitForDocumentEdited(browser, true);
  await browser.waitUntil(
    async () => !(await browser.attribute("#save-error-modal", "class")).split(/\s+/).includes("hidden"),
    15_000,
    "Expected the filename conflict dialog to appear",
  );
  // The dialog lists the file and its reason as separate lines.
  assert.equal(await browser.text("#save-error-list .save-error-file"), `Existing Track.${fixture.extension}`);
  assert.match(
    await browser.text("#save-error-list .save-error-reason"),
    new RegExp(`^A file named 'Existing Track\\.${fixture.extension}' already exists`),
  );

  const unchangedOriginal = fixture.read(fixture.fixturePath);
  assert.equal(unchangedOriginal.tags.TIT2, "Original title");
  assert.equal(unchangedOriginal.audioHash, fixture.audioHash);
  const unchangedConflict = fixture.read(fixture.conflictPath);
  assert.deepEqual(unchangedConflict.tags, fixture.conflictTags);
  assert.equal(unchangedConflict.audioHash, fixture.conflictAudioHash);

  await browser.click("#close-save-errors");
  await editFilename(browser, "Available Track");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await waitForDocumentEdited(browser, false);
  assert.equal(existsSync(fixture.fixturePath), false);
  assert.equal(existsSync(resolvedPath), true);

  const saved = fixture.read(resolvedPath);
  assert.equal(saved.tags.TIT2, "Original title");
  assert.equal(saved.audioHash, fixture.audioHash);
  const preservedConflict = fixture.read(fixture.conflictPath);
  assert.deepEqual(preservedConflict.tags, unchangedConflict.tags);
  assert.equal(preservedConflict.audioHash, fixture.conflictAudioHash);

  await reopenTrack(browser, resolvedPath);
  assert.equal(await browser.text(filenameSelector), "Available Track");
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
