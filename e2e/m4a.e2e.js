import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { mdatHash } from "./m4a-fixture.js";

const row = "#track-grid tbody tr[data-track-id]";

async function editCell(browser, key, value) {
  const selector = `${row} td.cell[data-key="${key}"]`;
  await browser.click(selector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${selector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(selector, value);
}

async function reopen(browser, filePath) {
  await browser.click("#tools-menu-action");
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const error = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", [arguments[0]])
      .then(() => done(null), reason => done(String(reason)));
  `, [filePath]);
  assert.equal(error, null);
  await browser.waitForText("#track-count", "1 track");
}

async function saveOne(browser) {
  await browser.click("#save-all");
  await browser.waitUntil(
    async () => (await browser.attribute("#save-all", "disabled")) !== null,
    15_000,
    "Expected saving to disable Save All",
  );
  await browser.waitUntil(
    async () => (await browser.attribute("#save-all", "disabled")) === null,
    15_000,
    "Expected saving to finish",
  );
  await browser.waitForText("#status", "Saved 1 track.");
}

export async function runM4a(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  assert.equal(await browser.text(`${row} td.cell[data-key="title"]`), "Original title");
  assert.equal(await browser.text(`${row} td.cell[data-key="artist"]`), "Original artist");
  assert.equal(await browser.text(`${row} td.cell[data-key="album"]`), "Original album");

  await editCell(browser, "title", "Updated title");
  await editCell(browser, "artist", "Updated artist");
  await editCell(browser, "album", "Updated album");
  await editCell(browser, "filename", "M4A Edited");

  const cover = `${row} td.cell[data-key="coverPath"]`;
  const rect = await browser.rect(cover);
  const dropError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("tauri://drag-drop", {
      paths: [arguments[0]],
      position: { x: arguments[1], y: arguments[2] }
    }).then(() => done(null), reason => done(String(reason)));
  `, [fixture.replacementArtworkPath, rect.x + rect.width / 2, rect.y + rect.height / 2]);
  assert.equal(dropError, null);
  await browser.waitUntil(
    async () => Boolean(await browser.attribute(cover, "data-value")),
    15_000,
    "Expected replacement artwork on the M4A track",
  );

  await saveOne(browser);
  const editedPath = path.join(fixture.directory, "M4A Edited.m4a");
  assert.equal(existsSync(fixture.fixturePath), false);
  assert.equal(existsSync(editedPath), true);
  assert.equal(mdatHash(editedPath), fixture.mediaHash);

  await reopen(browser, editedPath);
  assert.equal(await browser.text(`${row} td.cell[data-key="title"]`), "Updated title");
  assert.equal(await browser.text(`${row} td.cell[data-key="artist"]`), "Updated artist");
  assert.equal(await browser.text(`${row} td.cell[data-key="album"]`), "Updated album");
  await browser.waitForElement(`${cover} img.cover`);

  const renamedPath = path.join(fixture.directory, "M4A Renamed.m4a");
  const beforeRename = readFileSync(editedPath);
  await editCell(browser, "filename", "M4A Renamed");
  await saveOne(browser);
  assert.deepEqual(readFileSync(renamedPath), beforeRename);

  const mainHandle = await browser.currentWindowHandle();
  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');
  let formatterHandle;
  await browser.waitUntil(async () => {
    formatterHandle = (await browser.windowHandles()).find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Automatic Filename Formatter to open");
  await browser.switchToWindow(formatterHandle);
  await browser.click("#accept-warning");
  await browser.click("#use-open-files");
  await browser.waitForText("#source-summary", "1 source selection. Folders will be scanned recursively.");
  await browser.click("#review-names");
  await browser.waitForText("#count-ready", "1");
  assert.match(await browser.text(".result-row"), /M4A Renamed\.m4a[\s\S]*Updated artist - Updated title\.m4a/);
  const beforeFormatter = readFileSync(renamedPath);
  await browser.click("#rename-files");
  await browser.waitForText("#action-summary", "1 renamed · 0 unchanged · 0 not renamed");

  const formattedPath = path.join(fixture.directory, "Updated artist - Updated title.m4a");
  assert.deepEqual(readFileSync(formattedPath), beforeFormatter);
  await browser.switchToWindow(mainHandle);
  await browser.waitForText("#status", "Updated 1 open track after filename formatting.");
  await browser.waitForText(`${row} td.cell[data-key="filename"]`, "Updated artist - Updated title");
}
