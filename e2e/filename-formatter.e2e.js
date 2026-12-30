import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { edit, invoke } from "./journey-helpers.js";

const filenameSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="filename"]';

async function captureCopyReview(browser, name, fixture) {
  if (!process.env.VAUTA_E2E_SCREENSHOT_DIR || fixture.format !== "mp3") return;
  const directory = path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR);
  mkdirSync(directory, { recursive: true });
  const data = await browser.request("GET", browser.sessionPath("/screenshot"));
  writeFileSync(path.join(directory, `${name}.png`), Buffer.from(data, "base64"));
}


async function waitCounts(browser, expected) {
  await browser.waitUntil(async () => {
    const counts = await browser.executeSync(`
      return Object.fromEntries(["ready", "failed", "unchanged"].map(status => [status,
        Number(document.querySelector("#count-" + status).textContent.replaceAll(",", ""))]));
    `);
    return Object.entries(expected).every(([status, count]) => counts[status] === count);
  }, 15_000, `Expected automatic preview counts ${JSON.stringify(expected)}`);
}

async function setPattern(browser, value) {
  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = arguments[0];
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `, [value]);
}

async function dropSources(browser, paths) {
  const error = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    const currentWindow = window.__TAURI__.window.getCurrentWindow();
    window.__TAURI__.event.emitTo(currentWindow.label, "tauri://drag-drop", {paths: arguments[0], position: {x: 100, y: 100}})
      .then(() => done(null), error => done(String(error)));
  `, [paths]);
  assert.equal(error, null);
}

async function actOnRow(browser, filename, action) {
  assert.equal(await browser.executeSync(`
    const row = [...document.querySelectorAll(".result-row")].find(row => row.querySelector(":scope > .filename")?.textContent === arguments[0]);
    if (!row) return false;
    if (arguments[1] === "remove") row.querySelector(".row-remove").click();
    else {
      const bounds = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true, clientX: bounds.left + 10, clientY: bounds.top + 10}));
    }
    return true;
  `, [filename, action]), true, `Expected the preview row for ${filename}`);
}

export async function runFilenameFormatter(browser, fixture) {
  // The FLAC fixture stores two artists; a filename shows them as the grid does.
  const artist = fixture.read(fixture.fixturePath).tags.TPE1.split("\0").join("; ");
  await browser.waitForText("#track-count", "1 track");
  const mainHandle = await browser.currentWindowHandle();

  const openFormatter = async () => {
    await browser.click("#tools-menu-action");
    await browser.click('#tools-menu [data-tool="filename-formatter"]');
    let handle;
    await browser.waitUntil(async () => {
      handle = (await browser.windowHandles()).find(item => item !== mainHandle);
      return Boolean(handle);
    }, 15_000, "Expected Automatic Filename Formatter to open");
    await browser.switchToWindow(handle);
    // The page shows before its script runs, and a click before then is lost. The
    // script takes focus as its last step.
    await browser.waitUntil(() => browser.executeSync('return document.activeElement?.id === "formatter-app";'),
      15_000, "Expected Automatic Filename Formatter to finish loading");
    assert.deepEqual(await browser.executeSync(`
      return {warningHidden: document.querySelector("#warning-modal").classList.contains("hidden"),
        inert: document.querySelector("#formatter-app").inert};
    `), {warningHidden: true, inert: false}, "Preview is usable without a launch warning");
    return handle;
  };
  await openFormatter();
  await browser.closeWindow();
  await browser.waitUntil(async () => {
    const handles = await browser.windowHandles();
    return handles.length === 1 && handles[0] === mainHandle;
  }, 15_000, "Expected the native close action to close the formatter");
  await browser.switchToWindow(mainHandle);
  await openFormatter();

  await captureCopyReview(browser, "formatter-empty", fixture);
  assert.equal(await browser.attribute("#filename-scheme", "value"), "{Artist} - {Title}");
  assert.match(await browser.text("#scheme-example"), /\.mp3$/);
  await browser.click("#use-open-files");
  await waitCounts(browser, {ready: 1, failed: 0, unchanged: 0});
  assert.equal(await browser.executeSync('return document.querySelector(".result-row").children.length;'), 4);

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
  await browser.waitForText("#scheme-error", "Shorten the pattern to 256 characters or fewer.", 5000);
  await browser.waitForText("#action-summary", "Fix the filename pattern to preview 1 file", 5000);
  await captureCopyReview(browser, "formatter-pattern-error", fixture);
  assert.deepEqual(await browser.executeSync(`
    return {invalid: document.querySelector("#filename-scheme").getAttribute("aria-invalid"),
      exampleHidden: document.querySelector("#scheme-example-row").classList.contains("hidden"),
      status: document.querySelector(".result-status").textContent,
      problems: document.querySelector("#count-failed").textContent,
      renameDisabled: document.querySelector("#rename-files").disabled};
  `), {invalid: "true", exampleHidden: true, status: "No preview", problems: "–", renameDisabled: true},
  "A pattern error stays at the field instead of marking every file as a problem");

  const occupiedPath = path.join(fixture.directory, `Original title.${fixture.extension}`);
  writeFileSync(occupiedPath, "occupied destination");
  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = "{Title}";
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `);
  await browser.waitForText("#count-failed", "1");
  assert.equal(await browser.executeSync('return document.querySelector("#scheme-error").textContent;'), "", "A valid pattern clears its error");
  assert.equal(await browser.executeSync('return document.querySelector("#show-error-details").classList.contains("hidden");'), true, "A new status clears stale details");
  assert.equal(await browser.executeSync('return document.querySelector("#retry-problems").classList.contains("hidden");'), true, "Retry stays hidden until a rename has run");
  const rowReason = await browser.attribute(".proposal", "title");
  assert.match(rowReason, /already exists/i);
  assert.equal(await browser.executeSync('return document.querySelector(".result-row").getBoundingClientRect().height;'), 40, "Problem details preserve the virtual row height");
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
  const fieldLayout = await browser.executeSync(`
    return [...document.querySelectorAll("button[data-field]")].map(button => {
      const bounds = button.getBoundingClientRect();
      return {field: button.dataset.field, label: button.textContent.trim(), fits: bounds.left >= 0
        && bounds.right <= innerWidth + 1 && bounds.top >= 0 && bounds.bottom <= innerHeight + 1
        && button.scrollWidth <= button.clientWidth + 1};
    });
  `);
  assert.deepEqual(fieldLayout.map(({field, label}) => ({field, label})), [
    {field: "Artist", label: "Artist"}, {field: "Title", label: "Title"},
    {field: "Album", label: "Album"}, {field: "AlbumArtist", label: "Album Artist"},
    {field: "Genre", label: "Genre"}, {field: "TrackNumber", label: "Track #"},
    {field: "DiscNumber", label: "Disc #"}, {field: "Year", label: "Year"},
  ]);
  assert(fieldLayout.every(button => button.fits), `Tag buttons must fit at minimum size and 150% zoom: ${JSON.stringify(fieldLayout)}`);
  assert.equal(await browser.text("#error-details-text"), rowReason);
  assert.equal(await browser.text("#error-details-file"), realpathSync(fixture.fixturePath));
  await browser.pressEscape();
  assert.equal(await browser.executeSync('return document.activeElement.classList.contains("row-details");'), true, "Closing row details restores its button focus");
  assert.equal(await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke("set_zoom", {percent: 100}).then(() => done(null), error => done(String(error)));
  `), null);
  await browser.waitUntil(async () => await browser.executeSync('return document.documentElement.dataset.zoomPercent === "100";'), 5000, "Formatter zoom must reset");

  unlinkSync(occupiedPath);
  await browser.click("#refresh-preview");
  await waitCounts(browser, {ready: 1, failed: 0, unchanged: 0});
  assert.equal(await browser.text("#count-all"), "1", "Refresh preview keeps every file in the list");

  await browser.executeSync(`
    const pattern = document.querySelector("#filename-scheme");
    pattern.value = "{Artist} - {Title}";
    pattern.dispatchEvent(new Event("input", {bubbles: true}));
  `);
  await browser.waitForText("#count-ready", "1");
  const expectedPreview = new RegExp(
    `Golden Path\\.${fixture.extension}[\\s\\S]*${artist} - Original title\\.${fixture.extension}`,
  );
  let previewText = "";
  await browser.waitUntil(async () => {
    previewText = await browser.text(".result-row");
    return expectedPreview.test(previewText);
  }, 15_000, `Expected the ${fixture.format.toUpperCase()} filename preview`);
  assert.match(previewText, expectedPreview);
  const discoveryFolder = path.join(fixture.directory, "Formatter sources");
  const nestedFolder = path.join(discoveryFolder, "Nested");
  mkdirSync(nestedFolder, {recursive: true});
  const firstCopy = path.join(nestedFolder, `First source.${fixture.extension}`);
  const secondCopy = path.join(nestedFolder, `Second source.${fixture.extension}`);
  copyFileSync(fixture.fixturePath, firstCopy);
  copyFileSync(fixture.fixturePath, secondCopy);
  await dropSources(browser, [discoveryFolder]);
  await waitCounts(browser, {ready: 1, failed: 2, unchanged: 0});
  assert.equal(await browser.executeSync(`
    return [...document.querySelectorAll(".result-row")].filter(row => row.querySelector(".result-status").classList.contains("status-failed"))
      .every(row => !!row.querySelector(".proposal .row-reason"));
  `), true, "Conflicts keep their explanation in the proposal cell");
  await actOnRow(browser, path.basename(firstCopy), "remove");
  await waitCounts(browser, {ready: 2, failed: 0, unchanged: 0});
  assert.equal(existsSync(firstCopy), true, "Removing a preview row does not delete the file");

  await setPattern(browser, "{Title} - {Artist}");
  await browser.waitUntil(async () => (await browser.text("#result-rows")).includes(`Original title - ${artist}.${fixture.extension}`), 5000, "Pattern edits update the preview automatically");
  await waitCounts(browser, {ready: 2, failed: 0, unchanged: 0});
  assert.equal(await browser.executeSync('return [...document.querySelectorAll(".result-row > .filename")].some(node => node.textContent === arguments[0]);', [path.basename(firstCopy)]), false, "A removed folder-discovered row stays removed after a pattern edit");
  await actOnRow(browser, path.basename(secondCopy), "context");
  await browser.waitForElement("#remove-context-track");
  await browser.click("#remove-context-track");
  await waitCounts(browser, {ready: 1, failed: 0, unchanged: 0});
  assert.equal(existsSync(secondCopy), true, "The context-menu removal does not delete the file");
  await setPattern(browser, "{Artist} - {Title}");
  await browser.waitUntil(async () => (await browser.text("#result-rows")).includes(`${artist} - Original title.${fixture.extension}`), 5000, "Expected the original pattern preview");

  await browser.click("#rename-files");
  await browser.waitForText("#warning-title", "Rename 1 file?");
  await captureCopyReview(browser, "formatter-confirmation", fixture);
  assert.equal(await browser.text("#warning-description"), "This changes filenames on disk. Vauta cannot undo these changes.");
  assert.deepEqual(await browser.executeSync('return [document.activeElement.id, document.querySelector("#formatter-app").inert];'), ["cancel-warning", true]);
  assert.equal(await browser.executeSync(`
    const previous = new KeyboardEvent("keydown", {key: "Tab", bubbles: true, cancelable: true});
    document.activeElement.dispatchEvent(previous);
    const reachedAccept = previous.defaultPrevented && document.activeElement.id === "accept-warning";
    const next = new KeyboardEvent("keydown", {key: "Tab", shiftKey: true, bubbles: true, cancelable: true});
    document.activeElement.dispatchEvent(next);
    return reachedAccept && next.defaultPrevented && document.activeElement.id === "cancel-warning";
  `), true, "Confirmation keyboard focus stays within its actions");
  const confirmationLayout = await browser.executeSync(`
    const card = document.querySelector("#warning-modal .modal-card").getBoundingClientRect();
    return {top: card.top, bottom: card.bottom, right: card.right, width: innerWidth, height: innerHeight};
  `);
  assert(confirmationLayout.top >= 0 && confirmationLayout.bottom <= confirmationLayout.height + 1 && confirmationLayout.right <= confirmationLayout.width + 1, JSON.stringify(confirmationLayout));
  await browser.click("#cancel-warning");
  assert.deepEqual(await browser.executeSync('return [document.querySelector("#warning-modal").classList.contains("hidden"), document.querySelector("#formatter-app").inert, document.activeElement.id];'), [true, false, "rename-files"]);
  assert.equal(existsSync(fixture.fixturePath), true, "Cancel leaves the original name on disk");
  await browser.click("#rename-files");
  await browser.pressEscape();
  assert.deepEqual(await browser.executeSync('return [document.querySelector("#warning-modal").classList.contains("hidden"), document.activeElement.id];'), [true, "rename-files"]);
  assert.equal(existsSync(fixture.fixturePath), true, "Escape leaves the original name on disk");
  await browser.click("#rename-files");
  await browser.click("#accept-warning");
  await browser.waitForText("#action-summary", "1 renamed · 0 unchanged · 0 not renamed");
  await captureCopyReview(browser, "formatter-results", fixture);

  const renamedPath = path.join(fixture.directory, `${artist} - Original title.${fixture.extension}`);
  assert.equal(existsSync(fixture.fixturePath), false);
  assert.equal(existsSync(renamedPath), true);
  const renamed = fixture.read(renamedPath);
  assert.deepEqual(renamed.tags, fixture.trackFixtures[0].tags);
  assert.equal(renamed.audioHash, fixture.audioHash);

  await browser.switchToWindow(mainHandle);
  await browser.waitForText(filenameSelector, `${artist} - Original title`);
  assert.equal(await browser.text("#status"), "Updated 1 open track after renaming.");
  await browser.switchToWindow((await browser.windowHandles()).find(handle => handle !== mainHandle));

  const laterFolder = path.join(fixture.directory, "Added later");
  mkdirSync(laterFolder);
  const laterPath = path.join(laterFolder, `Later source.${fixture.extension}`);
  copyFileSync(renamedPath, laterPath);
  await dropSources(browser, [laterPath]);
  await waitCounts(browser, {ready: 1, failed: 0, unchanged: 1});
  assert.deepEqual(await browser.executeSync(`
    const row = [...document.querySelectorAll(".result-row")].find(row => row.querySelector(".status-unchanged"));
    const reason = row.querySelector(".proposal .row-reason");
    return {text: reason?.textContent, problem: reason?.classList.contains("problem")};
  `), {text: "Already formatted.", problem: false}, "Unchanged files retain their reason without problem styling");
  assert.equal(await browser.executeSync('return [...document.querySelectorAll(".result-row > .filename")].some(node => node.textContent === arguments[0]);', [path.basename(fixture.fixturePath)]), false, "Adding after rename uses the renamed source path");
  await browser.click("#rename-files");
  await browser.waitForText("#warning-title", "Rename 1 file?");
  await browser.click("#accept-warning");
  await browser.waitForText("#action-summary", "1 renamed · 1 unchanged · 0 not renamed");
  const laterRenamedPath = path.join(laterFolder, path.basename(renamedPath));
  assert.equal(existsSync(laterPath), false);
  const laterRenamed = fixture.read(laterRenamedPath);
  assert.deepEqual(laterRenamed.tags, fixture.trackFixtures[0].tags);
  assert.equal(laterRenamed.audioHash, fixture.audioHash);
  for (const untouched of [firstCopy, secondCopy]) {
    const original = fixture.read(untouched);
    assert.deepEqual(original.tags, fixture.trackFixtures[0].tags);
    assert.equal(original.audioHash, fixture.audioHash);
  }
  await browser.click("#clear-sources");
  await browser.waitUntil(async () => await browser.executeSync(`
    return !document.querySelector("#review-empty").classList.contains("hidden")
      && document.querySelector("#review-content").classList.contains("hidden")
      && document.querySelector("#result-rows").children.length === 0
      && document.querySelector("#rename-files").disabled;
  `), 5000, "Clear restores the empty preview");
  assert.equal(existsSync(renamedPath), true);
  assert.equal(existsSync(laterRenamedPath), true);

  await browser.switchToWindow(mainHandle);
  await browser.waitForText(filenameSelector, `${artist} - Original title`);
  await browser.executeSync(`
    const select = document.querySelector("#tag-layout");
    select.value = "appleMusic";
    select.dispatchEvent(new Event("change", {bubbles: true}));
  `);
  const editField = async (key, value) => {
    const selector = `#track-grid tbody tr[data-track-id] td.cell[data-key="${key}"]`;
    await browser.click(selector);
    await browser.pressEnter();
    const input = await browser.waitForElement(`${selector} input`);
    await browser.clear(input);
    if (value) await browser.sendKeys(input, value);
    await browser.pressEnter();
    await browser.waitForText(selector, value);
  };
  const extraFields = [
    {key: "albumArtist", token: "AlbumArtist", label: "Album Artist", value: "Saved album artist"},
    {key: "genre", token: "Genre", label: "Genre", value: "Saved genre"},
    {key: "trackNumber", token: "TrackNumber", label: "Track #", value: "1"},
  ];
  // Normalize all formats to the same missing-tag baseline before editing the grid.
  for (const field of extraFields) await editField(field.key, "");
  if (await browser.executeSync('return !document.querySelector("#save-all").disabled;')) {
    await browser.click("#save-all");
  }
  await browser.waitForText("#dirty-count", "0 unsaved tracks");
  const missingTagBytes = readFileSync(renamedPath);
  for (const field of extraFields) await editField(field.key, field.value);
  await browser.waitForText("#dirty-count", "1 unsaved track");

  const formatterHandle = (await browser.windowHandles()).find(handle => handle !== mainHandle);
  await browser.switchToWindow(formatterHandle);
  await browser.click("#use-open-files");
  for (const field of extraFields) {
    await setPattern(browser, "");
    await browser.click(`button[data-field="${field.token}"]`);
    assert.equal(await browser.attribute("#filename-scheme", "value"), `{${field.token}}`);
    await waitCounts(browser, {ready: 0, failed: 1, unchanged: 0});
    const missingField = new RegExp(field.label.replace(" #", "(?: #| number)"), "i");
    await browser.waitUntil(async () => missingField.test(await browser.attribute(".proposal", "title")), 5000,
      `Expected a missing saved ${field.label} problem`);
    assert.equal(await browser.executeSync('return document.querySelector("#rename-files").disabled;'), true);
    assert.deepEqual(readFileSync(renamedPath), missingTagBytes, "Missing saved tags must never rename or rewrite a file, even when the editor has a value");
  }
  await setPattern(browser, "{AlbumArtist} - {Genre} - {TrackNumber} - {Title}");
  await waitCounts(browser, {ready: 0, failed: 1, unchanged: 0});
  await captureCopyReview(browser, "formatter-missing-saved-fields", fixture);

  await browser.switchToWindow(mainHandle);
  await browser.click("#save-all");
  await browser.waitForText("#dirty-count", "0 unsaved tracks");
  await browser.waitForText("#status", "Saved 1 track.");
  const savedTags = fixture.read(renamedPath);
  assert.equal(savedTags.tags.TPE2, "Saved album artist");
  assert.equal(savedTags.tags.TCON, "Saved genre");
  assert.match(savedTags.tags.TRCK, /^1(?:\/\d+)?$/);
  assert.equal(savedTags.audioHash, fixture.audioHash);
  const savedBytes = readFileSync(renamedPath);

  await browser.switchToWindow(formatterHandle);
  await browser.click("#refresh-preview");
  await waitCounts(browser, {ready: 1, failed: 0, unchanged: 0});
  const extendedStem = "Saved album artist - Saved genre - 01 - Original title";
  await browser.waitUntil(async () => (await browser.text(".proposal")).includes(`${extendedStem}.${fixture.extension}`), 5000,
    "All added fields use saved tags and track numbers have at least two digits");
  await captureCopyReview(browser, "formatter-extended-fields-preview", fixture);
  await browser.click("#rename-files");
  await browser.waitForText("#warning-title", "Rename 1 file?");
  await browser.click("#accept-warning");
  await browser.waitForText("#action-summary", "1 renamed · 0 unchanged · 0 not renamed");
  const extendedPath = path.join(fixture.directory, `${extendedStem}.${fixture.extension}`);
  assert.equal(existsSync(renamedPath), false);
  assert.deepEqual(readFileSync(extendedPath), savedBytes, "Formatting with extended fields preserves every file byte");
  assert.deepEqual(fixture.read(extendedPath).tags, savedTags.tags);
  await browser.switchToWindow(mainHandle);
  await browser.waitForText(filenameSelector, extendedStem);
  assert.equal(await browser.text("#status"), "Updated 1 open track after renaming.");
}

export async function runUncertainFormatterRecovery(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const original = readFileSync(fixture.fixturePath);
  await edit(browser, 0, "artist", "Retained artist");
  const plan = await invoke(browser, "plan_filename_renames", { paths: fixture.fixturePaths, scheme: "{Title}", jobId: "uncertain-formatter" });
  assert.equal(plan.readyCount, 1);
  await invoke(browser, "set_e2e_commit_failure");
  const result = await invoke(browser, "apply_filename_rename_plan", { planId: plan.planId });
  assert.equal(result.renamed.length, 0); assert.equal(result.failed.length, 1);
  await browser.waitForText("#startup-recovery-summary", "1 unresolved recovery problem.");
  await browser.click("#retry-startup-recovery");
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.startupMode") === "editor", 5000, "Formatter recovery must restore the retained path");
  assert.deepEqual(readFileSync(fixture.fixturePath), original);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  assert.equal(await browser.text('td[data-key="artist"]'), "Retained artist");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).tags.TPE1, "Retained artist");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
}
