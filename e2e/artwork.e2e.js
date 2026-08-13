import assert from "node:assert/strict";

const coverSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="coverPath"]';

async function dropArtwork(browser, artworkPath) {
  const initialCellValue = await browser.attribute(coverSelector, "data-value");
  const rect = await browser.rect(coverSelector);
  const dropError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("tauri://drag-drop", {
      paths: [arguments[0]],
      position: { x: arguments[1], y: arguments[2] }
    }).then(() => done(null), error => done(String(error)));
  `, [artworkPath, rect.x + rect.width / 2, rect.y + rect.height / 2]);
  assert.equal(dropError, null);
  await browser.waitUntil(
    async () => await browser.attribute(coverSelector, "data-value") !== initialCellValue,
    15_000,
    "Expected the dropped artwork to appear in the grid",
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
    await browser.waitForText("#status", "Saved 1 track.");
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
  await browser.waitForText("#status", "Reverted 1 selected value to its last saved value.");
  await browser.waitUntil(
    async () => await browser.attribute(coverSelector, "data-value") !== replacementCellValue,
    15_000,
    "Expected revert to restore the saved cover artwork",
  );
  const reverted = fixture.read(fixture.fixturePath);
  assert.equal(reverted.artwork[0].hash, fixture.originalArtworkHash);
  assert.equal(reverted.audioHash, fixture.audioHash);

  await browser.click("#undo-action");
  await browser.waitUntil(
    async () => await browser.attribute(coverSelector, "data-value") === replacementCellValue,
    15_000,
    "Expected undo to restore the replacement cover artwork",
  );

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");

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
