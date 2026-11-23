import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { edit } from "./journey-helpers.js";

export async function runResourceLimits(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "artist", "Pending artist");
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.executeSync(`
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      types: ["text/plain"], getData: () => "x".repeat(65537)
    } });
    document.querySelector("#grid-wrap").dispatchEvent(event);
  `);
  await browser.waitForText("#status", "A tag field is too long. This change was not applied.");
  await browser.click("#import-details");
  await browser.waitForText("#import-details-title", "Error details");
  assert.match(await browser.text("#not-loaded-list .import-issue-reason"), /Limit: 65,536 UTF-16 code units\./);
  await browser.pressEscape();

  assert.equal(await browser.text('tr[data-row="0"] td[data-key="title"]'), "Original title");
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="artist"]'), "Pending artist");
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.click('tr[data-row="0"] td[data-key="title"]');
  await browser.pressEnter();
  await browser.waitForElement('tr[data-row="0"] td[data-key="title"] input');
  await browser.executeSync(`
    const input = document.querySelector('tr[data-row="0"] td[data-key="title"] input');
    input.value = "x".repeat(65537);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  `);
  await browser.pressEnter();
  await browser.waitUntil(async () => await browser.attribute('td.cell input', 'aria-invalid') === 'true', 5000, 'Rejected typed input must remain open');
  assert.equal(await browser.executeSync('return document.querySelector("td.cell input").value.length'), 65537);
  await browser.pressShortcut("s");
  assert.equal(await browser.executeSync('return document.querySelector("td.cell input").value.length'), 65537);
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.pressEscape();
  await browser.waitForText('tr[data-row="0"] td[data-key="title"]', "Original title");
  assert.equal(await browser.text('tr[data-row="0"] td[data-key="artist"]'), "Pending artist");
  await browser.click("#undo-action");
  // The FLAC fixture stores two artists, which the grid shows as "A; B".
  await browser.waitForText('tr[data-row="0"] td[data-key="artist"]', fixture.read(fixture.fixturePath).tags.TPE1.split("\0").join("; "));
  await browser.click("#redo-action");
  await browser.waitForText('tr[data-row="0"] td[data-key="artist"]', "Pending artist");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Original title");
  assert.equal(saved.tags.TPE1, "Pending artist");
  assert.equal(saved.audioHash, fixture.audioHash);
}
