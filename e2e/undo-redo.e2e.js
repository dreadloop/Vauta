import assert from "node:assert/strict";

import { readFixture } from "./mp3-fixture.js";

const titleSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="title"]';

async function editTitle(browser, value) {
  await browser.click(titleSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${titleSelector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(titleSelector, value);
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

export async function runUndoRedoSave(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "History title");

  await browser.pressShortcut("z");
  await browser.waitForText("#status", "Undid last change.");
  await browser.waitForText(titleSelector, "Original title");
  assert.equal(readFixture(fixture.fixturePath).tags.TIT2, "Original title");

  await browser.pressShortcut("z", { shift: true });
  await browser.waitForText("#status", "Redid last change.");
  await browser.waitForText(titleSelector, "History title");

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const saved = readFixture(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "History title");
  assert.equal(saved.audioHash, fixture.audioHash);

  await reopenTrack(browser, fixture.fixturePath);
  assert.equal(await browser.text(titleSelector), "History title");
  assert.equal(readFixture(fixture.fixturePath).tags.TIT2, "History title");
}
