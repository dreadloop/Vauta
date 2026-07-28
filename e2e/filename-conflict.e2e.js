import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";

import { readFixture } from "./mp3-fixture.js";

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
  const resolvedPath = path.join(fixture.directory, "Available Track.mp3");
  await browser.waitForText("#track-count", "1 track");
  await editFilename(browser, "Existing Track");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 failed.");
  await browser.waitUntil(
    async () => !(await browser.attribute("#save-error-modal", "class")).split(/\s+/).includes("hidden"),
    15_000,
    "Expected the filename conflict dialog to appear",
  );
  assert.match(
    await browser.text("#save-error-list"),
    /Existing Track\.mp3: A file named 'Existing Track\.mp3' already exists/,
  );

  const unchangedOriginal = readFixture(fixture.fixturePath);
  assert.equal(unchangedOriginal.tags.TIT2, "Original title");
  assert.equal(unchangedOriginal.audioHash, fixture.audioHash);
  const unchangedConflict = readFixture(fixture.conflictPath);
  assert.equal(unchangedConflict.tags.TIT2, "Existing destination");
  assert.equal(unchangedConflict.audioHash, fixture.conflictAudioHash);

  await browser.click("#close-save-errors");
  await editFilename(browser, "Available Track");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(existsSync(fixture.fixturePath), false);
  assert.equal(existsSync(resolvedPath), true);

  const saved = readFixture(resolvedPath);
  assert.equal(saved.tags.TIT2, "Original title");
  assert.equal(saved.audioHash, fixture.audioHash);
  const preservedConflict = readFixture(fixture.conflictPath);
  assert.equal(preservedConflict.tags.TIT2, "Existing destination");
  assert.equal(preservedConflict.audioHash, fixture.conflictAudioHash);

  await reopenTrack(browser, resolvedPath);
  assert.equal(await browser.text(filenameSelector), "Available Track");
}
