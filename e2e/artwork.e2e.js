import assert from "node:assert/strict";

import { formatCoverCellDiagnostics } from "./webdriver-client.js";

const coverSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="coverPath"]';
const coverAtRow = row => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="coverPath"]`;

async function waitForStatus(browser, expected) {
  try {
    await browser.waitForText("#status", expected);
  } catch (error) {
    try {
      const snapshot = await browser.coverCellDiagnostics(coverSelector);
      error.message += ` (${formatCoverCellDiagnostics(snapshot)})`;
    } catch (diagnosticError) {
      error.message += ` (status diagnostics unavailable: ${diagnosticError.message})`;
    }
    throw error;
  }
}

async function dropArtwork(browser, artworkPath, selector = coverSelector) {
  const initialCellValue = await browser.attribute(selector, "data-value");
  const dropError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    const cell = document.querySelector(arguments[1]);
    if (!cell) { done("the target cover cell is not mounted"); return; }
    const rect = cell.getBoundingClientRect();
    window.__TAURI__.event.emit("tauri://drag-drop", {
      paths: [arguments[0]],
      position: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }).then(() => done(null), error => done(String(error)));
  `, [artworkPath, selector]);
  assert.equal(dropError, null);
  await browser.waitForCoverCellValue(
    selector,
    value => value !== initialCellValue && !value?.startsWith("embedded-artwork|"),
    "Expected the dropped artwork to appear in the grid",
  );
}

export async function runArtworkClipboardPaste(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  const sourceCover = coverAtRow(0);
  const destinationCover = coverAtRow(1);
  const initialDestinationValue = await browser.attribute(destinationCover, "data-value");

  await dropArtwork(browser, fixture.replacementArtworkPath, sourceCover);
  const sourceValue = await browser.attribute(sourceCover, "data-value");
  assert.equal(await browser.attribute(destinationCover, "data-value"), initialDestinationValue);

  await browser.click(sourceCover);
  await browser.click("#copy-selected");
  await waitForStatus(browser, "Copied cover art.");
  await browser.click(destinationCover);
  const pasteDispatched = await browser.executeSync(`
    document.querySelector("#grid-wrap").dispatchEvent(
      new Event("paste", { bubbles: true, cancelable: true })
    );
    return true;
  `);
  assert.equal(pasteDispatched, true);
  await waitForStatus(browser, "Pasted cover art.");
  await browser.waitForCoverCellValue(
    destinationCover,
    value => value !== initialDestinationValue,
    "Expected keyboard paste to install native clipboard artwork",
  );
  assert.notEqual(await browser.attribute(destinationCover, "data-value"), sourceValue);

  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 2 tracks.");
  const saved = fixture.trackFixtures.map(track => fixture.read(track.path));
  assert.equal(saved[0].artwork.length, 1);
  assert.equal(saved[1].artwork.length, 1);
  for (const track of saved) {
    assert.equal(track.artwork[0].mimeType, "image/jpeg");
    assert.deepEqual(track.artwork[0].dimensions, { width: 96, height: 96 });
  }
  for (let index = 0; index < saved.length; index += 1) {
    assert.equal(saved[index].audioHash, fixture.trackFixtures[index].audioHash);
  }

  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", arguments[0])
      .then(() => done(null), error => done(String(error)));
  `, [fixture.fixturePaths]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "2 tracks");
  await browser.waitForElement(`${destinationCover} img.cover`);
  assert.deepEqual(
    fixture.trackFixtures.map(track => fixture.read(track.path).artwork),
    saved.map(track => track.artwork),
  );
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

export async function runArtworkReplacement(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");

  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath);
    await browser.click("#save-all");
    await waitForStatus(browser, "Saved 1 track.");
    fixture.originalArtworkHash = fixture.read(fixture.fixturePath).artwork[0].hash;
  }

  const before = fixture.read(fixture.fixturePath);
  assert.equal(before.artwork.length, fixture.initialArtworkCount ?? 1);
  assert.equal(before.artwork[0].hash, fixture.originalArtworkHash);
  assert.deepEqual(before.artwork[0].dimensions, { width: 32, height: 32 });

  await dropArtwork(browser, fixture.replacementArtworkPath);
  const replacementCellValue = await browser.attribute(coverSelector, "data-value");

  await browser.click(coverSelector);
  await browser.click("#revert-selected");
  await waitForStatus(browser, "Reverted 1 selected value to its last saved value.");
  await browser.waitForCoverCellValue(
    coverSelector,
    value => value !== replacementCellValue,
    "Expected revert to restore the saved cover artwork",
  );
  const reverted = fixture.read(fixture.fixturePath);
  assert.equal(reverted.artwork[0].hash, fixture.originalArtworkHash);
  assert.equal(reverted.audioHash, fixture.audioHash);

  await browser.click("#undo-action");
  await browser.waitForCoverCellValue(
    coverSelector,
    value => value === replacementCellValue,
    "Expected undo to restore the replacement cover artwork",
  );

  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 1 track.");

  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.artwork.length, 1);
  assert.equal(saved.artwork[0].mimeType, "image/jpeg");
  assert.notEqual(saved.artwork[0].hash, fixture.originalArtworkHash);
  assert.deepEqual(saved.artwork[0].dimensions, { width: 96, height: 96 });
  assert.equal(saved.audioHash, fixture.audioHash);

  await reopenTrack(browser, fixture.fixturePath);
  await browser.waitForElement(`${coverSelector} img.cover`);
  const reopened = fixture.read(fixture.fixturePath);
  assert.deepEqual(reopened.artwork, saved.artwork);
  assert.equal(reopened.audioHash, fixture.audioHash);
}
