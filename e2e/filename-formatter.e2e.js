import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";

const filenameSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="filename"]';

export async function runFilenameFormatter(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const mainHandle = await browser.currentWindowHandle();

  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');
  let formatterHandle;
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    formatterHandle = handles.find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Automatic Filename Formatter to open");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Filename changes cannot be undone");
  await browser.click("#cancel-warning");
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    return handles.length === 1 && handles[0] === mainHandle;
  }, 15_000, "Expected Cancel to close Automatic Filename Formatter");
  await browser.switchToWindow(mainHandle);

  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');

  formatterHandle = undefined;
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    formatterHandle = handles.find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Automatic Filename Formatter to open");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Filename changes cannot be undone");
  await browser.click("#accept-warning");
  await browser.closeWindow();
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    return handles.length === 1 && handles[0] === mainHandle;
  }, 15_000, "Expected the window close action to close Automatic Filename Formatter");
  await browser.switchToWindow(mainHandle);

  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');
  formatterHandle = undefined;
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    formatterHandle = handles.find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Automatic Filename Formatter to reopen");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Filename changes cannot be undone");
  assert.equal(await browser.text("#experimental-badge"), "Experimental");
  assert.equal(await browser.text("#warning-description"), "Files are renamed on disk. Vauta cannot undo this.");
  await browser.click("#accept-warning");

  assert.equal(await browser.attribute("#filename-scheme", "value"), "{Artist} - {Title}");
  await browser.click("#use-open-files");
  await browser.waitForText("#source-summary", "1 source selection. Folders will be scanned recursively.");
  await browser.click("#review-names");
  await browser.waitForText("#count-ready", "1");
  const expectedPreview = new RegExp(
    `Golden Path\\.${fixture.extension}[\\s\\S]*Original artist - Original title\\.${fixture.extension}`,
  );
  let previewText = "";
  await browser.waitUntil(async () => {
    previewText = await browser.text(".result-row");
    return expectedPreview.test(previewText);
  }, 15_000, `Expected the ${fixture.format.toUpperCase()} filename preview`);
  assert.match(previewText, expectedPreview);
  await browser.click("#rename-files");
  await browser.waitForText("#action-summary", "1 renamed · 0 unchanged · 0 not renamed");

  const renamedPath = path.join(fixture.directory, `Original artist - Original title.${fixture.extension}`);
  assert.equal(existsSync(fixture.fixturePath), false);
  assert.equal(existsSync(renamedPath), true);
  const renamed = fixture.read(renamedPath);
  assert.deepEqual(renamed.tags, fixture.trackFixtures[0].tags);
  assert.equal(renamed.audioHash, fixture.audioHash);

  await browser.switchToWindow(mainHandle);
  await browser.waitForText(filenameSelector, "Original artist - Original title");
  assert.equal(await browser.text("#status"), "Updated 1 open track after filename formatting.");
}
