import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { waitForDocumentEdited } from "./document-edited.js";
import { assertSaveDialogLayout, changeExternalArtist, edit, emit } from "./journey-helpers.js";

export async function runMissingPeer(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  await edit(browser, 0, "title", "Healthy saved");
  await edit(browser, 1, "title", "Missing unsaved");
  unlinkSync(fixture.fixturePaths[1]);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 1 remains unsaved.");
  await waitForDocumentEdited(browser, true);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Healthy saved");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  assert.equal(existsSync(fixture.fixturePaths[1]), false);
  await browser.pressEscape();
  assert.match(await browser.attribute("#save-error-modal", "class"), /\bhidden\b/, "Escape closes the save errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
}

export async function runExternalChange(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  await edit(browser, 0, "title", "Pending title");
  await edit(browser, 1, "title", "Healthy title");
  const bytes = readFileSync(fixture.fixturePath);
  const artist = bytes.indexOf(Buffer.from("Original artist"));
  assert(artist >= 0);
  Buffer.from("External artist").copy(bytes, artist);
  writeFileSync(fixture.fixturePath, bytes);
  // Force a deterministic fingerprint change even on coarse timestamp filesystems.
  const later = new Date(Date.now() + 2000);
  utimesSync(fixture.fixturePath, later, later);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 1 remains unsaved.");
  assert.match(await browser.text("#save-error-list"), /Remove and reopen/);
  assert.deepEqual(readFileSync(fixture.fixturePath), bytes);
  // The external edit replaced the first artist; the FLAC fixture also has a second.
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1.split("\0")[0], "External artist");
  assert.equal(fixture.read(fixture.fixturePaths[1]).tags.TIT2, "Healthy title");
  fixture.fixturePaths.forEach((file, index) => assert.equal(fixture.read(file).audioHash, fixture.trackFixtures[index].audioHash));
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.click("#remove-rows");
  await browser.click("#confirm-remove");
  await browser.waitForText("#track-count", "1 track");
  await emit(browser, "open-paths", [fixture.fixturePath]);
  await browser.waitForText("#track-count", "2 tracks");
  assert.equal((await browser.text('tr[data-row="1"] td[data-key="artist"]')).split("; ")[0], "External artist");
  await edit(browser, 1, "title", "Reopened title");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  // The external edit replaced the first artist; the FLAC fixture also has a second.
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1.split("\0")[0], "External artist");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Reopened title");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}

export async function runAuthoritativeSave(browser, fixture) {
  await browser.waitForText("#track-count", "5 tracks");
  const [a, b, c, healthy, missing] = fixture.fixturePaths;
  const retrySelector = `#save-error-list button[data-track-id="${await browser.attribute('tr[data-row="0"]', "data-track-id")}"]`;
  const originals = fixture.fixturePaths.map(file => fixture.read(file));
  for (let row = 0; row < 5; row++) await edit(browser, row, "title", `Vauta title ${row}`);
  changeExternalArtist(fixture, a);
  changeExternalArtist(fixture, b);
  changeExternalArtist(fixture, c);
  unlinkSync(missing);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track; 4 remain unsaved.");
  await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id') === "close-save-errors", 5000, "The error dialog must focus Close after its scheduled frame");
  assert.equal(await browser.executeSync('return document.querySelectorAll("#save-error-list button").length'), 3);
  assert.equal(await browser.attribute("#save-error-modal", "aria-describedby"), "save-error-summary save-overwrite-warning");
  assert.equal(await browser.text("#save-vauta-values-all"), "Save Vauta values for all 3 files");
  // Tab reaches each retry and the missing file's diagnostic before the
  // bulk action and Close.
  await browser.pressTab();
  assert.equal(await browser.executeSync('return Boolean(document.activeElement.closest("#save-error-list"))'), true);
  for (let retry = 0; retry < 3; retry++) await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.tagName'), "SUMMARY", "Missing-file diagnostics are keyboard accessible");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "save-vauta-values-all");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "close-save-errors");
  const healthyBytes = readFileSync(healthy);
  // Every retry accepts only the revision previously reported to the dialog.
  const changedAgain = changeExternalArtist(fixture, a, "F");
  await browser.click(retrySelector);
  await browser.waitForText("#status", "Saved 0 tracks; 4 remain unsaved.");
  assert.deepEqual(readFileSync(a), changedAgain);
  // Exercise long-content layout without changing the values the retry submits.
  if (fixture.extension === "mp3") {
    await browser.executeSync('document.querySelector("#save-error-list li span").textContent += arguments[0]', [" LongFilename".repeat(20)]);
    await assertSaveDialogLayout(browser, fixture, "multiple-failures");
  }
  await browser.click(retrySelector);
  await browser.waitForText("#status", "Saved 1 track; 3 remain unsaved.");
  // Vauta writes its Artist as the grid shows it, one value even where the
  // file had several (the FLAC fixture stores two).
  const vautaArtist = tags => tags.TPE1.split("\0").join("; ");
  assert.equal(fixture.read(a).tags.TPE1, vautaArtist(originals[0].tags));
  assert.equal(fixture.read(a).tags.TIT2, "Vauta title 0");
  assert.equal(await browser.text("#save-vauta-values-all"), "Save Vauta values for all 2 files");
  await browser.click("#save-vauta-values-all");
  await browser.waitForText("#status", "Saved 2 tracks; 1 remains unsaved.");
  assert.equal(await browser.executeSync('return document.querySelectorAll("#save-error-list button").length'), 0);
  assert.equal(await browser.attribute("#save-error-modal", "aria-describedby"), "save-error-summary");
  assert.match(await browser.text("#save-error-list"), /moved, renamed, or deleted outside Vauta\. Put it back where it was, then try again\./);
  await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id') === "close-save-errors", 5000, "Close must receive focus for the non-retryable failure");
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.tagName'), "SUMMARY");
  // The driver dispatches untrusted key events, which cannot activate a
  // browser's native summary disclosure. Tab reachability is checked above.
  await browser.click("#save-error-list .error-diagnostic summary");
  assert.equal(await browser.executeSync('return document.querySelector("#save-error-list .error-diagnostic").open'), true);
  assert.match(await browser.text("#save-error-list .error-diagnostic p"), /Could not find imported file/);
  await browser.pressTab();
  assert.equal(await browser.executeSync('return document.activeElement.id'), "close-save-errors");
  [a,b,c,healthy].forEach((file, index) => {
    const result = fixture.read(file);
    assert.equal(result.tags.TIT2, `Vauta title ${index}`);
    // The healthy file never had its Artist rewritten, so it keeps its values.
    const healthyFile = file === healthy;
    assert.equal(result.tags.TPE1, healthyFile ? originals[index].tags.TPE1 : vautaArtist(originals[index].tags));
    assert.equal(result.audioHash, originals[index].audioHash);
  });
  assert.deepEqual(readFileSync(healthy), healthyBytes, "A successfully saved peer must not be rewritten by retries");
  await browser.click("#close-save-errors");
  await browser.waitForText("#dirty-count", "1 unsaved track");
}

export async function runAuthoritativeRemove(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  await edit(browser, 0, "title", "Authoritative remove");
  changeExternalArtist(fixture, fixture.fixturePath);
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.click("#remove-rows");
  await browser.click("#save-and-remove");
  await browser.waitForText("#status", "Saved 0 tracks; 1 remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#track-count", "0 tracks");
  await browser.waitForText("#status", "Removed 1 track from the list.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Authoritative remove");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}
