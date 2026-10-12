import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

async function waitForTrackCount(browser, text) {
  await browser.waitForText("#track-count", text);
}

async function editCell(browser, key, value) {
  const cellSelector = `#track-grid tbody tr[data-track-id] td.cell[data-key="${key}"]`;
  await browser.click(cellSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${cellSelector} input`);
  await browser.waitUntil(() => browser.executeSync(`
    return document.activeElement === document.querySelector(arguments[0]);
  `, [`${cellSelector} input`]), 5_000, "Expected the cell editor to receive keyboard focus");
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(cellSelector, value);
}

export async function runGoldenPath(browser, fixture) {
  const originalPath = fixture.fixturePath;
  const savedPath = path.join(path.dirname(originalPath), `Renamed Track.${fixture.extension}`);

  await waitForTrackCount(browser, "1 track");
  const saveGeometry = () => browser.executeSync(`
    return ["save-all", "settings-action"].map(id => {
      const rect = document.getElementById(id).getBoundingClientRect();
      return { left: rect.left, width: rect.width };
    });
  `);
  const cleanSaveGeometry = await saveGeometry();
  const disabledSaveGeometry = await browser.executeSync(`
    const save = document.getElementById("save-all");
    const disabled = save.disabled;
    try {
      save.disabled = true;
      return ["save-all", "settings-action"].map(id => {
        const rect = document.getElementById(id).getBoundingClientRect();
        return { left: rect.left, width: rect.width };
      });
    } finally {
      save.disabled = disabled;
    }
  `);
  assert.deepEqual(disabledSaveGeometry, cleanSaveGeometry, "disabling Save must not move or resize Save and Settings");
  assert.deepEqual(await saveGeometry(), cleanSaveGeometry, "restoring Save must preserve Save and Settings geometry");
  await editCell(browser, "title", "Golden title");
  await editCell(browser, "artist", "Golden artist");
  await editCell(browser, "album", "Golden album");
  await editCell(browser, "filename", "Renamed Track");

  await browser.waitForText("#save-label", "Save all");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.deepEqual(await saveGeometry(), cleanSaveGeometry, "unsaved edits must not move or resize Save and Settings");
  const unsavedPresentation = await browser.executeSync(`
    return {
      dirtyCells: document.querySelectorAll("td.cell.dirty").length,
      dirtySummaryHidden: document.querySelector("#dirty-count").classList.contains("hidden"),
      saveEnabled: !document.querySelector("#save-all").disabled,
    };
  `);
  assert.deepEqual(unsavedPresentation, {
    dirtyCells: 4,
    dirtySummaryHidden: false,
    saveEnabled: true,
  });

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await browser.waitForText("#save-label", "Save all");
  assert.equal(await browser.executeSync(`
    return document.querySelector("#dirty-count").classList.contains("hidden");
  `), true);
  assert.deepEqual(await saveGeometry(), cleanSaveGeometry, "saving edits must preserve Save and Settings geometry");

  assert.equal(existsSync(originalPath), false);
  assert.equal(existsSync(savedPath), true);
  const saved = fixture.read(savedPath);
  assert.equal(saved.tags.TIT2, "Golden title");
  assert.equal(saved.tags.TPE1, "Golden artist");
  assert.equal(saved.tags.TALB, "Golden album");
  assert.equal(saved.audioHash, fixture.audioHash);

  await browser.click("#tools-menu-action");
  await browser.click("#clean-list");
  await waitForTrackCount(browser, "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", [arguments[0]])
      .then(() => done(null), error => done(String(error)));
  `, [savedPath]);
  assert.equal(reopenError, null);
  await waitForTrackCount(browser, "1 track");

  assert.equal(await browser.text('td.cell[data-key="title"]'), "Golden title");
  assert.equal(await browser.text('td.cell[data-key="artist"]'), "Golden artist");
  assert.equal(await browser.text('td.cell[data-key="album"]'), "Golden album");
  assert.equal(await browser.text('td.cell[data-key="filename"]'), "Renamed Track");

  // A filename-only rename must move the file without rewriting or copying
  // bytes: the renamed file is byte-for-byte identical to the saved file.
  const renamedAgainPath = path.join(path.dirname(originalPath), `Renamed Again.${fixture.extension}`);
  const beforeRenameBytes = readFileSync(savedPath);
  await editCell(browser, "filename", "Renamed Again");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await browser.waitForText("#save-label", "Save all");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(existsSync(savedPath), false);
  assert.equal(existsSync(renamedAgainPath), true);
  assert.deepEqual(readFileSync(renamedAgainPath), beforeRenameBytes);
  const renamedAgain = fixture.read(renamedAgainPath);
  assert.equal(renamedAgain.tags.TIT2, "Golden title");
  assert.equal(renamedAgain.tags.TPE1, "Golden artist");
  assert.equal(renamedAgain.tags.TALB, "Golden album");
  assert.equal(renamedAgain.audioHash, fixture.audioHash);
}
