import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

const filenameSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="filename"]';

async function captureCopyReview(browser, name, fixture) {
  if (!process.env.VAUTA_E2E_SCREENSHOT_DIR || fixture.format !== "mp3") return;
  const directory = path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR);
  mkdirSync(directory, { recursive: true });
  const data = await browser.request("GET", browser.sessionPath("/screenshot"));
  writeFileSync(path.join(directory, `${name}.png`), Buffer.from(data, "base64"));
}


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
  }, 15_000, "Expected Rename files from tags to open");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Vauta cannot undo filename changes");
  await browser.click("#cancel-warning");
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    return handles.length === 1 && handles[0] === mainHandle;
  }, 15_000, "Expected Cancel to close Rename files from tags");
  await browser.switchToWindow(mainHandle);

  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');

  formatterHandle = undefined;
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    formatterHandle = handles.find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Rename files from tags to open");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Vauta cannot undo filename changes");
  await browser.click("#accept-warning");
  await browser.closeWindow();
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    return handles.length === 1 && handles[0] === mainHandle;
  }, 15_000, "Expected the window close action to close Rename files from tags");
  await browser.switchToWindow(mainHandle);

  await browser.click("#tools-menu-action");
  await browser.click('#tools-menu [data-tool="filename-formatter"]');
  formatterHandle = undefined;
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    formatterHandle = handles.find(handle => handle !== mainHandle);
    return Boolean(formatterHandle);
  }, 15_000, "Expected Rename files from tags to reopen");
  await browser.switchToWindow(formatterHandle);
  await browser.waitForText("#warning-title", "Vauta cannot undo filename changes");
  assert.equal(await browser.text("#experimental-badge"), "Experimental");
  assert.equal(await browser.text("#warning-description"), "Renaming changes filenames on disk. Vauta cannot undo it.");
  await browser.click("#accept-warning");

  assert.equal(await browser.attribute("#filename-scheme", "value"), "{Artist} - {Title}");
  await browser.click("#use-open-files");
  await browser.waitForText("#source-summary", "1 selected item. Subfolders are included.");

  const rawError = "Could not change zoom: diagnostic <not markup> & original detail";
  assert.equal(await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("zoom-error", arguments[0]).then(() => done(null), error => done(String(error)));
  `, [rawError]), null);
  await browser.waitForText("#operation-status", "Could not change zoom.");
  await browser.click("#show-error-details");
  await browser.waitForText("#error-details-title", "Error details");
  await captureCopyReview(browser, "formatter-error-details", fixture);
  assert.deepEqual(await browser.executeSync(`
    const text = document.querySelector("#error-details-text");
    return {text: text.textContent, children: text.children.length, inert: document.querySelector("#formatter-app").inert, focused: document.activeElement.id};
  `), {text: rawError, children: 0, inert: true, focused: "close-error-details"});
  assert.equal(await browser.executeSync(`
    const event = new KeyboardEvent("keydown", {key: "Tab", bubbles: true, cancelable: true});
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented && document.activeElement.id === "error-details-text";
  `), true, "Tab stays within the diagnostic dialog");
  assert.equal(await browser.executeSync(`
    const event = new KeyboardEvent("keydown", {key: "Tab", shiftKey: true, bubbles: true, cancelable: true});
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented && document.activeElement.id === "close-error-details";
  `), true, "Shift+Tab stays within the diagnostic dialog");
  await browser.pressEscape();
  assert.deepEqual(await browser.executeSync(`
    return {hidden: document.querySelector("#error-details-modal").classList.contains("hidden"), inert: document.querySelector("#formatter-app").inert, focused: document.activeElement.id};
  `), {hidden: true, inert: false, focused: "show-error-details"});

  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = "x".repeat(256);
    pattern.setSelectionRange(256, 256);
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `);
  await browser.click('button[data-field="Title"]');
  await browser.click("#review-names");
  await browser.waitForText("#operation-status", "The filename pattern is too long. Shorten it and review filenames again.");
  await browser.click("#show-error-details");
  assert.match(await browser.text("#error-details-text"), /Limit: 256 UTF-16 code units\./);
  await browser.pressEscape();

  writeFileSync(path.join(fixture.directory, `Original title.${fixture.extension}`), "occupied destination");
  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = "{Title}";
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `);
  await browser.click("#review-names");
  await browser.waitForText("#count-failed", "1");
  assert.equal(await browser.executeSync('return document.querySelector("#show-error-details").classList.contains("hidden");'), true, "A new status clears stale details");
  const rowReason = await browser.attribute(".proposal", "title");
  assert.match(rowReason, /already exists/i);
  assert.equal(await browser.executeSync('return document.querySelector(".result-row").getBoundingClientRect().height;'), 54, "Problem details preserve the virtual row height");
  await captureCopyReview(browser, "formatter-problem-preview", fixture);
  await browser.click(".row-details");
  await browser.waitForText("#error-details-title", "File details");
  assert.equal(await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    Promise.all([
      window.__TAURI__.core.invoke("set_e2e_zoom_window_size", {width: 800, height: 600}),
      window.__TAURI__.core.invoke("set_zoom", {percent: 150}),
    ]).then(() => done(null), error => done(String(error)));
  `), null);
  await browser.waitForNativeWindowSize(800, 600);
  await browser.waitUntil(async () => await browser.executeSync('return document.documentElement.dataset.zoomPercent === "150";'), 5000, "Formatter zoom must settle");
  const detailsLayout = await browser.executeSync(`
    const card = document.querySelector("#error-details-modal .modal-card").getBoundingClientRect();
    const close = document.querySelector("#close-error-details").getBoundingClientRect();
    return {top: card.top, bottom: card.bottom, right: card.right, height: innerHeight, width: innerWidth,
      closeTop: close.top, closeBottom: close.bottom};
  `);
  assert(detailsLayout.top >= 0 && detailsLayout.bottom <= detailsLayout.height + 1
    && detailsLayout.right <= detailsLayout.width + 1 && detailsLayout.closeTop >= 0
    && detailsLayout.closeBottom <= detailsLayout.height + 1, JSON.stringify(detailsLayout));
  await captureCopyReview(browser, "formatter-file-details-minimum-150", fixture);
  assert.equal(await browser.text("#error-details-text"), rowReason);
  assert.equal(await browser.text("#error-details-file"), realpathSync(fixture.fixturePath));
  await browser.pressEscape();
  assert.equal(await browser.executeSync('return document.activeElement.classList.contains("row-details");'), true, "Closing row details restores its button focus");
  assert.equal(await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke("set_zoom", {percent: 100}).then(() => done(null), error => done(String(error)));
  `), null);
  await browser.waitUntil(async () => await browser.executeSync('return document.documentElement.dataset.zoomPercent === "100";'), 5000, "Formatter zoom must reset");

  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = "{Artist} - {Title}";
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `);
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
  assert.equal(await browser.text("#status"), "Updated 1 open track after renaming.");
}
