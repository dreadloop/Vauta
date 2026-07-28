import assert from "node:assert/strict";

import { readFixture } from "./mp3-fixture.js";

function cell(row, key) {
  return `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="${key}"]`;
}

async function addToSelection(browser, selector) {
  const selected = await browser.executeSync(`
    const element = document.querySelector(arguments[0]);
    if (!element) return false;
    element.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true
    }));
    return true;
  `, [selector]);
  assert.equal(selected, true, `Could not select ${selector}`);
}

async function selectCells(browser, selectors) {
  await browser.click(selectors[0]);
  for (const selector of selectors.slice(1)) await addToSelection(browser, selector);
}

async function copySelectedText(browser) {
  return browser.executeSync(`
    const values = new Map();
    const clipboardData = {
      types: [],
      setData(type, value) {
        values.set(type, value);
        if (!this.types.includes(type)) this.types.push(type);
      },
      getData(type) { return values.get(type) || ""; }
    };
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    document.querySelector("#grid-wrap").dispatchEvent(event);
    return clipboardData.getData("text/plain");
  `);
}

async function openContextMenu(browser, selector) {
  return browser.executeSync(`
    const element = document.querySelector(arguments[0]);
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 8,
      clientY: rect.top + 8
    }));
    return true;
  `, [selector]);
}

async function reopenTracks(browser, paths) {
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", arguments[0])
      .then(() => done(null), error => done(String(error)));
  `, [paths]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "3 tracks");
}

export async function runBatchEditing(browser, fixture) {
  await browser.waitForText("#track-count", "3 tracks");

  await selectCells(browser, [cell(0, "artist"), cell(1, "artist"), cell(2, "artist")]);
  await browser.pressEnter();
  const artistInput = await browser.waitForElement(`${cell(2, "artist")} input`);
  await browser.clear(artistInput);
  await browser.sendKeys(artistInput, "Batch artist");
  await browser.pressEnter();
  for (let row = 0; row < 3; row += 1) {
    await browser.waitForText(cell(row, "artist"), "Batch artist");
  }

  await selectCells(browser, [cell(0, "title"), cell(0, "artist"), cell(0, "album")]);
  const copied = await copySelectedText(browser);
  assert.equal(copied, "Original title\tBatch artist\tOriginal album");
  await browser.waitForText("#status", "Copied selected cells.");
  await browser.click("#copy-selected");
  await browser.waitForText("#status", "Copied selected cells.");

  await selectCells(browser, [
    cell(1, "title"), cell(1, "artist"), cell(1, "album"),
    cell(2, "title"), cell(2, "artist"), cell(2, "album"),
  ]);
  assert.equal(await openContextMenu(browser, cell(1, "title")), true);
  await browser.click('#cell-context-menu [data-action="paste"]');
  await browser.waitForText("#status", "Pasted cell value.");
  for (const row of [1, 2]) {
    await browser.waitForText(cell(row, "title"), "Original title");
    await browser.waitForText(cell(row, "artist"), "Batch artist");
    await browser.waitForText(cell(row, "album"), "Original album");
  }

  assert.equal(await openContextMenu(browser, cell(1, "title")), true);
  await browser.waitForText('#cell-context-menu [data-action="remove"] [data-label]', "Remove 2 tracks from list");
  await browser.click('#cell-context-menu [data-action="remove"]');
  await browser.waitForText("#remove-warning", "2 tracks have unsaved changes. Removing them will discard those changes.");
  await browser.click("#cancel-remove");

  await selectCells(browser, [cell(1, "album"), cell(2, "album")]);
  assert.equal(await openContextMenu(browser, cell(1, "album")), true);
  await browser.waitForText('#cell-context-menu [data-action="clear"] [data-label]', "Clear selected values");
  await browser.click('#cell-context-menu [data-action="clear"]');
  await browser.waitUntil(
    async () => await browser.text(cell(1, "album")) === "" && await browser.text(cell(2, "album")) === "",
    5_000,
    "Expected the context-menu clear action to affect both selected album cells",
  );
  await browser.click("#undo-action");
  for (const row of [1, 2]) await browser.waitForText(cell(row, "album"), "Original album");

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 3 tracks.");
  for (const track of fixture.trackFixtures) {
    const saved = readFixture(track.path);
    assert.equal(saved.tags.TIT2, "Original title");
    assert.equal(saved.tags.TPE1, "Batch artist");
    assert.equal(saved.tags.TALB, "Original album");
    assert.equal(saved.audioHash, track.audioHash);
  }

  await reopenTracks(browser, fixture.fixturePaths);
  for (let row = 0; row < 3; row += 1) {
    assert.equal(await browser.text(cell(row, "title")), "Original title");
    assert.equal(await browser.text(cell(row, "artist")), "Batch artist");
    assert.equal(await browser.text(cell(row, "album")), "Original album");
  }
}
