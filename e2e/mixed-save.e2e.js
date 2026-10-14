import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";

async function trackIdForFilename(browser, filenameStem) {
  const trackId = await browser.executeSync(`
    const row = [...document.querySelectorAll("#track-grid tbody tr[data-track-id]")]
      .find(candidate => candidate.querySelector('td.cell[data-key="filename"]')?.textContent.trim() === arguments[0]);
    return row?.dataset.trackId || null;
  `, [filenameStem]);
  assert(trackId, `Could not find the ${filenameStem} track`);
  return trackId;
}

async function editCell(browser, trackId, key, value) {
  const selector = `#track-grid tbody tr[data-track-id="${trackId}"] td.cell[data-key="${key}"]`;
  await browser.click(selector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${selector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(selector, value);
}

export async function runMixedSave(browser, fixture) {
  await browser.waitForText("#track-count", "3 tracks");
  const mp3Id = await trackIdForFilename(browser, "Golden Path");
  const m4aId = await trackIdForFilename(browser, "Mixed M4A");
  const flacId = await trackIdForFilename(browser, "Mixed FLAC");

  await editCell(browser, mp3Id, "title", "MP3 pending title");
  await editCell(browser, mp3Id, "filename", "Existing Track");
  await editCell(browser, m4aId, "title", "M4A committed title");
  await editCell(browser, flacId, "title", "FLAC committed title");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 2 tracks; 1 file remains unsaved.");
  await browser.waitUntil(
    async () => !(await browser.attribute("#save-error-modal", "class")).split(/\s+/).includes("hidden"),
    15_000,
    "Expected the partial preparation failure dialog",
  );

  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");
  const partiallySavedM4a = fixture.read(fixture.m4aPath);
  assert.equal(partiallySavedM4a.tags.TIT2, "M4A committed title");
  assert.equal(partiallySavedM4a.audioHash, fixture.m4aAudioHash);
  const partiallySavedFlac = fixture.read(fixture.flacPath);
  assert.equal(partiallySavedFlac.tags.TIT2, "FLAC committed title");
  assert.equal(partiallySavedFlac.audioHash, fixture.flacAudioHash);
  assert.equal(fixture.read(fixture.conflictPath).audioHash, fixture.conflictAudioHash);

  await browser.click("#close-save-errors");
  await editCell(browser, mp3Id, "filename", "Mixed MP3");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const renamedMp3Path = path.join(fixture.directory, "Mixed MP3.mp3");
  assert.equal(existsSync(renamedMp3Path), true);
  assert.equal(fixture.read(renamedMp3Path).tags.TIT2, "MP3 pending title");
  assert.equal(fixture.read(renamedMp3Path).audioHash, fixture.audioHash);

  await editCell(browser, mp3Id, "title", "MP3 mixed commit");
  await editCell(browser, m4aId, "title", "M4A mixed commit");
  await editCell(browser, flacId, "title", "FLAC mixed commit");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 3 tracks.");
  assert.equal(fixture.read(renamedMp3Path).tags.TIT2, "MP3 mixed commit");
  assert.equal(fixture.read(renamedMp3Path).audioHash, fixture.audioHash);
  assert.equal(fixture.read(fixture.m4aPath).tags.TIT2, "M4A mixed commit");
  assert.equal(fixture.read(fixture.m4aPath).audioHash, fixture.m4aAudioHash);
  assert.equal(fixture.read(fixture.flacPath).tags.TIT2, "FLAC mixed commit");
  assert.equal(fixture.read(fixture.flacPath).audioHash, fixture.flacAudioHash);
}
