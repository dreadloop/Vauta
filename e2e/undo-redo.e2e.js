import assert from "node:assert/strict";
import { waitForDocumentEdited } from "./document-edited.js";
import { emit } from "./journey-helpers.js";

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

export async function runUndoRedoSave(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await waitForDocumentEdited(browser, false);
  await editTitle(browser, "History title");
  await waitForDocumentEdited(browser, true);

  await browser.click("#undo-action");
  await browser.waitForText("#status", "Undid last change.");
  await browser.waitForText(titleSelector, "Original title");
  await waitForDocumentEdited(browser, false);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  await browser.click("#redo-action");
  await browser.waitForText("#status", "Redid last change.");
  await browser.waitForText(titleSelector, "History title");
  await waitForDocumentEdited(browser, true);

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await waitForDocumentEdited(browser, false);
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "History title");
  assert.equal(saved.audioHash, fixture.audioHash);

  await editTitle(browser, "Toolbar revert");
  await waitForDocumentEdited(browser, true);
  await browser.click("#revert-selected");
  await browser.waitForText("#status", "Restored 1 cell to its last saved value.");
  await browser.waitForText(titleSelector, "History title");
  await waitForDocumentEdited(browser, false);

  await browser.click("#undo-action");
  await browser.waitForText(titleSelector, "Toolbar revert");
  await browser.click(titleSelector);
  await browser.pressShortcut("r");
  await browser.waitForText("#status", "Restored 1 cell to its last saved value.");
  await browser.waitForText(titleSelector, "History title");

  await editTitle(browser, "Context revert");
  assert.equal(await openContextMenu(browser, titleSelector), true);
  await browser.waitForText('#cell-context-menu [data-action="revert"] [data-label]', "Revert to saved");
  await browser.click('#cell-context-menu [data-action="revert"]');
  await browser.waitForText(titleSelector, "History title");

  const reverted = fixture.read(fixture.fixturePath);
  assert.equal(reverted.tags.TIT2, "History title");
  assert.equal(reverted.audioHash, fixture.audioHash);

  await reopenTrack(browser, fixture.fixturePath);
  assert.equal(await browser.text(titleSelector), "History title");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "History title");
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
