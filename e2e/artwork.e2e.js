import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { waitForDocumentEdited } from "./document-edited.js";
import { createFlacFixture } from "./flac-fixture.js";
import { edit, emit, selectCells } from "./journey-helpers.js";
import { createM4aFixture } from "./m4a-fixture.js";
import { createFixture, removeFixtureDirectory } from "./mp3-fixture.js";
import { formatCoverCellDiagnostics } from "./webdriver-client.js";

const coverSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="coverPath"]';
const coverAtRow = row => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="coverPath"]`;

async function waitForStatus(browser, expected) {
  try {
    await browser.waitForText("#status", expected);
  } catch (error) {
    try {
      const snapshot = await browser.coverCellDiagnostics(coverSelector);
      error.message += ` (${formatCoverCellDiagnostics(snapshot)})`;
    } catch (diagnosticError) {
      error.message += ` (status diagnostics unavailable: ${diagnosticError.message})`;
    }
    throw error;
  }
}

// The cover is each fixture's first image. The FLAC fixture also has a back cover.
function assertOtherImagesKept(before, saved) {
  assert.ok(saved.artwork.length, "Expected a saved cover");
  assert.deepEqual(saved.artwork.slice(1), before.artwork.slice(1), "Expected only the cover image to change");
}

export async function dropArtwork(browser, artworkPath, selector = coverSelector) {
  const initialCellValue = await browser.attribute(selector, "data-value");
  const dropError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    const artwork = arguments[0], selector = arguments[1];
    // Let initial layout/virtualization paint before taking native drop coordinates.
    requestAnimationFrame(() => requestAnimationFrame(async () => {
      try {
      const view = window.__TAURI__.window.getCurrentWindow();
      const [size, scale] = await Promise.all([view.innerSize(), view.scaleFactor()]);
      const measuredZoom = size.width / scale / innerWidth;
      const nativeDropScale = navigator.platform.startsWith("Win") ? measuredZoom * scale : measuredZoom;
      const cell = document.querySelector(selector);
      if (!cell) { done("the target cover cell is not mounted"); return; }
      const rect = cell.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (document.elementFromPoint(x, y)?.closest("td.cell") !== cell) {
        done("the target cover cell is not exposed at its drop point"); return;
      }
      const operation = navigator.platform.startsWith("Mac")
        ? window.__TAURI__.core.invoke("set_e2e_drop_paths", {paths: [artwork]}).then(() => {
          const transfer = new DataTransfer();
          transfer.items.add(new File([""], artwork.split("/").at(-1)));
          document.elementFromPoint(x, y).dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer}));
        })
        : window.__TAURI__.event.emit("tauri://drag-drop", {
          paths: [artwork],
          position: { x: x * (nativeDropScale), y: y * (nativeDropScale) }
        });
      operation.then(() => done(null), error => done(String(error)));
      } catch (error) { done(String(error)); }
    }));
  `, [artworkPath, selector]);
  assert.equal(dropError, null);
  await browser.waitForCoverCellValue(
    selector,
    value => value !== initialCellValue && !value?.startsWith("embedded-artwork|"),
    "Expected the dropped artwork to appear in the grid",
  );
}

export async function runArtworkDropTarget(browser, fixture) {
  await browser.waitForText("#track-count", "6 tracks");
  const drag = async (kind, row, fraction = 0.5, paths = [fixture.replacementArtworkPath], coveredByModal = false) => {
    const error = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      const [kind, selector, fraction, paths, coveredByModal] = arguments;
      const view = window.__TAURI__.window.getCurrentWindow();
      Promise.all([view.innerSize(), view.scaleFactor()]).then(([size, scale]) => {
      const measuredZoom = size.width / scale / innerWidth;
      const nativeDropScale = navigator.platform.startsWith("Win") ? measuredZoom * scale : measuredZoom;
      const cell = document.querySelector(selector), rect = cell.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height * fraction;
      const operation = navigator.platform.startsWith("Mac")
        ? (kind === "drop" ? window.__TAURI__.core.invoke("set_e2e_drop_paths", {paths})
          : kind === "enter" || kind === "leave" ? window.__TAURI__.core.invoke("set_e2e_artwork_drag_hint", {phase: kind, paths}) : Promise.resolve()).then(() => {
          const transfer = new DataTransfer();
          // Protected hover has no readable FileList or filename. Only the native
          // metadata hint can classify it; release supplies the browser files.
          if (kind === "drop") for (const path of paths) transfer.items.add(new File([""], path.split("/").at(-1)));
          const type = kind === "enter" ? "dragenter" : kind === "over" ? "dragover" : kind === "leave" ? "dragleave" : "drop";
          const hit = document.elementFromPoint(x, y);
          if (coveredByModal ? !hit?.closest(".modal") : hit?.closest("td.cell") !== cell) throw new Error("Browser drag must hit the expected cell or covering modal");
          hit.dispatchEvent(new DragEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer}));
        })
        : window.__TAURI__.event.emit("tauri://drag-" + (kind === "leave" ? "leave" : kind), {
          ...(kind === "over" ? {} : {paths}), position: {x: x * (nativeDropScale), y: y * (nativeDropScale)}
        });
      operation.then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));
      }).catch(error => done(String(error)));
    `, [kind, coverAtRow(row), fraction, paths, coveredByModal]);
    assert.equal(error, null);
  };
  const hasArtworkHighlight = () => browser.executeSync('return !!document.querySelector(".artwork-drop-target");');
  const expectNoTarget = () => browser.waitUntil(async () => !await hasArtworkHighlight(), 5000, "Expected the artwork destination highlight to clear");
  const expectTarget = async row => {
    await browser.waitUntil(async () => await browser.executeSync('const cells=[...document.querySelectorAll(".artwork-drop-target")];return cells.length===1 && cells[0].dataset.row===String(arguments[0]);', [row]), 5000, "Expected only the cursor artwork cell to be highlighted");
  };
  const mac = await browser.executeSync('return navigator.platform.startsWith("Mac");');
  for (const [width, height, zoom] of [[1240, 720, 1], [960, 540, 1], [1240, 720, 1.5], [1240, 720, 0.8], ...(mac ? [[1240, 720, 1.25]] : [])]) {
    {
      const error = await browser.executeAsync(`
        const done = arguments[arguments.length - 1];
        (arguments[0] === 1.25
          ? window.__TAURI__.core.invoke("set_e2e_artwork_zoom", {zoom: arguments[0]})
          : window.__TAURI__.core.invoke("set_zoom", {percent: Math.round(arguments[0] * 100)}))
          .then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));
      `, [zoom]);
      assert.equal(error, null);
    }
    // 125% is a defensive macOS browser-target regression outside the product
    // presets. It intentionally bypasses state; macOS never converts native positions.
    if (zoom !== 1.25) await browser.waitForZoom(Math.round(zoom * 100));
    const resizeError = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      window.__TAURI__.core.invoke("set_e2e_zoom_window_size", {width: arguments[0], height: arguments[1]})
        .then(() => done(null), error => done(String(error)));
    `,[width,height]);
    assert.equal(resizeError, null);
    // Native resize is asynchronous; rendered frames alone do not acknowledge it.
    const dimensions = await browser.waitForNativeWindowSize(width, height);
    assert.equal(dimensions.width,width); assert.equal(dimensions.height,height);
    assert(Math.abs(dimensions.zoom-zoom)<0.005, `Expected actual engine zoom ${zoom}, got ${dimensions.zoom}`);
    await drag("enter", 0, 0.1);
    for (const [row, fraction] of [[0, 0.1], [0, 0.9], [1, 0.1], [4, 0.9]]) {
      await drag("over", row, fraction);
      await expectTarget(row);
    }
    await drag("leave", 4);
    await expectNoTarget();
    const previousTarget = await browser.attribute(coverAtRow(3), "data-value");
    const neighbors = await Promise.all([0, 1, 2, 4, 5].map(row => browser.attribute(coverAtRow(row), "data-value")));
    await drag("drop", 3, 0.1);
    await browser.waitForCoverCellValue(coverAtRow(3), value => value !== previousTarget, "Zoomed drop should reach the cursor row");
    for (const [index, row] of [0, 1, 2, 4, 5].entries()) assert.equal(await browser.attribute(coverAtRow(row), "data-value"), neighbors[index]);
  }
  // Compare the transient green treatment with an actual selected, dirty cell.
  await browser.executeAsync(`const done=arguments[arguments.length-1];window.__TAURI__.core.invoke("set_zoom",{percent:100}).then(()=>done(null),error=>done(String(error)));`);
  await browser.waitUntil(async () => await browser.executeSync('return document.documentElement.dataset.zoomPercent;') === "100", 5000, "Expected 100% zoom before visual review");
  await browser.click(coverAtRow(3));
  assert.equal(await browser.attribute(coverAtRow(3), "aria-selected"), "true");
  const screenshotDirectory = process.env.VAUTA_E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR) : path.join(fixture.directory, "artwork-drop-qa");
  mkdirSync(screenshotDirectory, {recursive: true});
  for (const theme of ["light", "dark"]) {
    await browser.executeSync('const control=document.querySelector(`#dark-mode input[value="${arguments[0]}"]`);control.checked=true;control.dispatchEvent(new Event("change",{bubbles:true}));', [theme]);
    const selectedStyle = await browser.executeSync('return getComputedStyle(document.querySelector(arguments[0])).boxShadow;', [coverAtRow(3)]);
    await drag("enter", 3); await expectTarget(3);
    const dropStyle = await browser.executeSync('return getComputedStyle(document.querySelector(arguments[0])).boxShadow;', [coverAtRow(3)]);
    assert.notEqual(dropStyle, selectedStyle, "Drop treatment must differ from selection");
    assert.equal(await browser.attribute(coverAtRow(3), "aria-selected"), "true");
    const selectedImage = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(screenshotDirectory, `artwork-drop-${theme}-selected.png`), Buffer.from(selectedImage, "base64"));
    await drag("over", 2); await expectTarget(2);
    const emptyImage = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(screenshotDirectory, `artwork-drop-${theme}-empty.png`), Buffer.from(emptyImage, "base64"));
    await drag("leave", 2);
    await expectNoTarget();
    assert.equal(await browser.attribute(coverAtRow(3), "aria-selected"), "true");
    assert.equal(await browser.executeSync('return getComputedStyle(document.querySelector(arguments[0])).boxShadow;', [coverAtRow(3)]), selectedStyle);
  }
  // A full-window modal must block both preview and replacement at the cell's point.
  const beforeModal = await Promise.all([0, 1, 2, 3, 4, 5].map(row => browser.attribute(coverAtRow(row), "data-value")));
  await browser.click("#remove-rows");
  await browser.waitForElement("#remove-modal:not(.hidden)");
  await drag("enter", 3, 0.5, undefined, true); await expectNoTarget();
  await drag("drop", 3, 0.5, undefined, true);
  await waitForStatus(browser, "Drop the image onto an Art cell.");
  assert.deepEqual(await Promise.all([0, 1, 2, 3, 4, 5].map(row => browser.attribute(coverAtRow(row), "data-value"))), beforeModal);
  await browser.click("#cancel-remove");
  await drag("enter", 1, 0.9, [fixture.fixturePath]);
  assert.equal(await hasArtworkHighlight(), false, "Audio files must not decorate an artwork destination");
  await drag("leave", 1);
  await drag("enter", 2, 0.9);
  await expectTarget(2);
  if (mac) {
    // WebKit can report a null relatedTarget and (0,0) for a child transition.
    await browser.executeSync('document.dispatchEvent(new DragEvent("dragleave",{bubbles:true,clientX:0,clientY:0}));');
    await expectNoTarget();
    await drag("over", 2, 0.9); await expectTarget(2);
  }
  const original = [];
  for (let row = 0; row < 6; row++) original.push(await browser.attribute(coverAtRow(row), "data-value"));
  // Drop at a fresh point: never reuse an earlier hover target.
  await drag("drop", 3, 0.1);
  await browser.waitForCoverCellValue(coverAtRow(3), value => value !== original[3], "Drop should reach the cursor row");
  await expectNoTarget();
  for (let row = 0; row < 6; row++) if (row !== 3) assert.equal(await browser.attribute(coverAtRow(row), "data-value"), original[row], "Neighboring artwork must stay unchanged");
  const targetPath = await browser.executeSync('return document.querySelector(\'tr[data-row="3"] td[data-key="filename"]\').textContent;');
  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 1 track.");
  let modified = 0;
  for (const track of fixture.trackFixtures) {
    const saved = fixture.read(track.path);
    assert.equal(saved.audioHash, track.audioHash);
    if (saved.artwork.length) {
      modified++;
      assert.equal(path.parse(track.path).name, targetPath);
      assert.deepEqual(saved.artwork[0].dimensions, {width: 96, height: 96});
    }
  }
  assert.equal(modified, 1);
}

export async function runBmpArtworkDrop(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const before = fixture.read(fixture.fixturePath);
  const bitmap = Buffer.alloc(62);
  bitmap.write("BM"); bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(54, 10); bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(2, 18); bitmap.writeInt32LE(1, 22);
  bitmap.writeUInt16LE(1, 26); bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(8, 34);
  Buffer.from([0, 0, 255, 0, 255, 0, 0, 0]).copy(bitmap, 54);
  const source = path.join(fixture.directory, "Cover.BMP");
  writeFileSync(source, bitmap);
  await dropArtwork(browser, source);
  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  assertOtherImagesKept(before, saved);
  assert.equal(saved.artwork[0].mimeType, "image/jpeg");
  assert.deepEqual(saved.artwork[0].dimensions, { width: 2, height: 1 });
  assert.equal(saved.audioHash, fixture.audioHash);
  await reopenTrack(browser, fixture.fixturePath);
  await browser.waitForElement(`${coverSelector} img.cover`);
  assert.deepEqual(fixture.read(fixture.fixturePath).artwork, saved.artwork);
}

export async function runCopiedArtworkFilePaste(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const before = fixture.read(fixture.fixturePath);
  const artwork = path.join(fixture.directory, "Café #%.PNG");
  copyFileSync(fixture.replacementArtworkPath, artwork);
  const missing = path.join(fixture.directory, "Missing.png");
  const seed = async paths => {
    const error = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      window.__TAURI__.core.invoke("set_e2e_file_clipboard", { paths: arguments[0] })
        .then(() => done(null), error => done(String(error)));
    `, [paths]);
    assert.equal(error, null);
  };
  await browser.click(coverSelector);
  await seed([artwork]);
  await browser.click("#paste-selected");
  await waitForStatus(browser, "Pasted cover art.");
  await browser.waitForElement(`${coverSelector} img.cover`);
  const pastedValue = await browser.attribute(coverSelector, "data-value");
  for (const [paths, message] of [
    [[artwork, artwork], "exactly one"],
    [[missing], "Could not access the cover-art file"],
    [[fixture.fixturePath], "Could not"],
  ]) {
    // Windows accepts only files that exist, so this one goes missing after the copy.
    if (paths[0] === missing) copyFileSync(artwork, missing);
    await seed(paths);
    if (paths[0] === missing) rmSync(missing);
    await browser.click("#paste-selected");
    await browser.waitUntil(async () => (await browser.text("#status")).includes(message), 5000, message);
    if (paths[0] === missing) {
      await browser.click("#import-details");
      const diagnostic = await browser.text("#not-loaded-list .import-issue-reason");
      assert.match(diagnostic, /Could not access the cover-art file/);
      assert.match(diagnostic, /No such file|could not be found|os error 2/i);
      await browser.pressEscape();
    }
    assert.equal(await browser.attribute(coverSelector, "data-value"), pastedValue, "rejected file copies must retain existing artwork");
  }
  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  assertOtherImagesKept(before, saved);
  assert.deepEqual(saved.artwork[0].dimensions, { width: 96, height: 96 }, "paste the referenced artwork, not the competing 1px TIFF icon");
  assert.equal(saved.audioHash, fixture.audioHash);
  await reopenTrack(browser, fixture.fixturePath);
  await browser.waitForElement(`${coverSelector} img.cover`);
  assert.deepEqual(fixture.read(fixture.fixturePath).artwork, saved.artwork);
}

export async function runArtworkClipboardPaste(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  const before = fixture.trackFixtures.map(track => fixture.read(track.path));
  const sourceCover = coverAtRow(0);
  const destinationCover = coverAtRow(1);
  const initialDestinationValue = await browser.attribute(destinationCover, "data-value");

  await dropArtwork(browser, fixture.replacementArtworkPath, sourceCover);
  const sourceValue = await browser.attribute(sourceCover, "data-value");
  assert.equal(await browser.attribute(destinationCover, "data-value"), initialDestinationValue);

  await browser.click(sourceCover);
  await browser.click("#copy-selected");
  await waitForStatus(browser, "Copied cover art.");
  await browser.click(destinationCover);
  const pasteDispatched = await browser.executeSync(`
    document.querySelector("#grid-wrap").dispatchEvent(
      new Event("paste", { bubbles: true, cancelable: true })
    );
    return true;
  `);
  assert.equal(pasteDispatched, true);
  await waitForStatus(browser, "Pasted cover art.");
  await browser.waitForCoverCellValue(
    destinationCover,
    value => value !== initialDestinationValue,
    "Expected keyboard paste to install native clipboard artwork",
  );
  assert.notEqual(await browser.attribute(destinationCover, "data-value"), sourceValue);

  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 2 tracks.");
  const saved = fixture.trackFixtures.map(track => fixture.read(track.path));
  saved.forEach((track, index) => assertOtherImagesKept(before[index], track));
  for (const track of saved) {
    assert.equal(track.artwork[0].mimeType, "image/jpeg");
    assert.deepEqual(track.artwork[0].dimensions, { width: 96, height: 96 });
  }
  for (let index = 0; index < saved.length; index += 1) {
    assert.equal(saved[index].audioHash, fixture.trackFixtures[index].audioHash);
  }

  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", arguments[0])
      .then(() => done(null), error => done(String(error)));
  `, [fixture.fixturePaths]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "2 tracks");
  await browser.waitForElement(`${destinationCover} img.cover`);
  assert.deepEqual(
    fixture.trackFixtures.map(track => fixture.read(track.path).artwork),
    saved.map(track => track.artwork),
  );
}

export async function runRowCopyWithCover(browser, fixture) {
  await browser.waitForText("#track-count", "2 tracks");
  const before = fixture.trackFixtures.map(track => fixture.read(track.path));
  const cell = (row, key) => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="${key}"]`;
  const rowCells = row => ["coverPath", "title", "artist"].map(key => cell(row, key));
  const destinationValues = async () => ({
    cover: await browser.attribute(cell(1, "coverPath"), "data-value"),
    title: await browser.text(cell(1, "title")),
    artist: await browser.text(cell(1, "artist")),
    album: await browser.text(cell(1, "album")),
  });
  const initial = await destinationValues();

  await dropArtwork(browser, fixture.replacementArtworkPath, cell(0, "coverPath"));
  const sourceCover = await browser.attribute(cell(0, "coverPath"), "data-value");
  const sourceTitle = await browser.text(cell(0, "title"));
  const sourceArtist = await browser.text(cell(0, "artist"));
  assert.notEqual(sourceCover, initial.cover);

  await selectCells(browser, rowCells(0));
  await browser.click("#copy-selected");
  await waitForStatus(browser, "Copied selected cells and cover art.");
  await selectCells(browser, rowCells(1));
  await browser.click("#paste-selected");
  await waitForStatus(browser, "Pasted cell values and cover art.");
  await browser.waitForCoverCellValue(
    cell(1, "coverPath"),
    value => value === sourceCover,
    "Expected the paste to install the copied row's cover",
  );
  await browser.waitForText(cell(1, "title"), sourceTitle);
  await browser.waitForText(cell(1, "artist"), sourceArtist);
  assert.equal(await browser.text(cell(1, "album")), initial.album, "Unselected cells stay as they are");

  // Text and cover are one undo step.
  await browser.click("#undo-action");
  await browser.waitForText(cell(1, "title"), initial.title);
  assert.deepEqual(await destinationValues(), initial);
  assert.equal(await browser.attribute(cell(0, "coverPath"), "data-value"), sourceCover, "Undo leaves the dropped source cover");

  // Pasting onto only the Art cell fills rightward from it, like any paste.
  await browser.click(cell(1, "coverPath"));
  await browser.click("#paste-selected");
  await waitForStatus(browser, "Pasted cell values and cover art.");
  await browser.waitForCoverCellValue(
    cell(1, "coverPath"),
    value => value === sourceCover,
    "Expected the Art-cell paste to install the copied row's cover",
  );
  await browser.waitForText(cell(1, "title"), sourceTitle);
  await browser.waitForText(cell(1, "artist"), sourceArtist);
  assert.equal(await browser.text(cell(1, "album")), initial.album, "Cells beyond the copied row stay as they are");
  await browser.click("#undo-action");
  await browser.waitForText(cell(1, "title"), initial.title);
  assert.deepEqual(await destinationValues(), initial);
  await browser.click("#redo-action");
  await browser.waitForText(cell(1, "title"), sourceTitle);
  assert.equal(await browser.attribute(cell(1, "coverPath"), "data-value"), sourceCover);

  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 2 tracks.");
  const [source, destination] = fixture.trackFixtures.map(track => fixture.read(track.path));
  assert.equal(destination.tags.TIT2, sourceTitle);
  assert.equal(destination.tags.TPE1, sourceArtist);
  assert.equal(destination.tags.TALB, fixture.trackFixtures[1].tags.TALB);
  assertOtherImagesKept(before[0], source);
  assertOtherImagesKept(before[1], destination);
  assert.equal(destination.artwork[0].hash, source.artwork[0].hash, "Save wrote the copied cover bytes");
  fixture.trackFixtures.forEach((track, index) => {
    assert.equal([source, destination][index].audioHash, track.audioHash);
  });
}

export async function reopenTrack(browser, filePath) {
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

export async function runArtworkReplacement(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");

  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath);
    await browser.click("#save-all");
    await waitForStatus(browser, "Saved 1 track.");
    fixture.originalArtworkHash = fixture.read(fixture.fixturePath).artwork[0].hash;
  }

  const before = fixture.read(fixture.fixturePath);
  assert.equal(before.artwork.length, fixture.initialArtworkCount ?? 1);
  assert.equal(before.artwork[0].hash, fixture.originalArtworkHash);
  assert.deepEqual(before.artwork[0].dimensions, { width: 32, height: 32 });

  await dropArtwork(browser, fixture.replacementArtworkPath);
  const replacementCellValue = await browser.attribute(coverSelector, "data-value");

  await browser.click(coverSelector);
  await browser.click("#revert-selected");
  await waitForStatus(browser, "Restored 1 cell to its last saved value.");
  await browser.waitForCoverCellValue(
    coverSelector,
    value => value !== replacementCellValue,
    "Expected revert to restore the saved cover artwork",
  );
  const reverted = fixture.read(fixture.fixturePath);
  assert.equal(reverted.artwork[0].hash, fixture.originalArtworkHash);
  assert.equal(reverted.audioHash, fixture.audioHash);

  await browser.click("#undo-action");
  await browser.waitForCoverCellValue(
    coverSelector,
    value => value === replacementCellValue,
    "Expected undo to restore the replacement cover artwork",
  );

  await browser.click("#save-all");
  await waitForStatus(browser, "Saved 1 track.");

  const saved = fixture.read(fixture.fixturePath);
  assertOtherImagesKept(before, saved);
  assert.equal(saved.artwork[0].mimeType, "image/jpeg");
  assert.notEqual(saved.artwork[0].hash, fixture.originalArtworkHash);
  assert.deepEqual(saved.artwork[0].dimensions, { width: 96, height: 96 });
  assert.equal(saved.audioHash, fixture.audioHash);

  await reopenTrack(browser, fixture.fixturePath);
  await browser.waitForElement(`${coverSelector} img.cover`);
  const reopened = fixture.read(fixture.fixturePath);
  assert.deepEqual(reopened.artwork, saved.artwork);
  assert.equal(reopened.audioHash, fixture.audioHash);
}

export async function runMacosFileDropRouting(browser, fixture) {
  await browser.waitForText("#track-count", "6 tracks");
  const artwork = path.join(fixture.directory, "Café #%.PNG");
  copyFileSync(fixture.replacementArtworkPath, artwork);
  const drop = async (paths, selector, names = paths.map(value => path.basename(value))) => {
    const error = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      const [paths, selector, names] = arguments;
      window.__TAURI__.core.invoke("set_e2e_drop_paths", {paths}).then(() => {
        const transfer = new DataTransfer();
        for (const name of names) transfer.items.add(new File([""], name));
        const target = document.querySelector(selector);
        const rect = target.getBoundingClientRect();
        target.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, clientX: rect.left + 1, clientY: rect.top + 1, dataTransfer: transfer}));
        done(null);
      }, error => done(String(error)));
    `, [paths, selector, names]);
    assert.equal(error, null);
  };
  await drop([artwork], 'td.cell[data-key="title"]');
  await waitForStatus(browser, "Drop the image onto an Art cell.");
  assert.equal(await browser.text("#track-count"), "6 tracks");
  assert.equal(await browser.executeSync(`return [...document.querySelectorAll('td.cell[data-key="coverPath"]')].every(cell => cell.dataset.value === "||none");`), true);
  await drop([artwork], coverSelector, ["Wrong.PNG"]);
  await waitForStatus(browser, "The dragged files changed before the drop could be read. Drop them again.");
  assert.equal(await browser.text("#track-count"), "6 tracks");
  await drop([artwork], coverSelector);
  await browser.waitForCoverCellValue(coverSelector, value => value !== "||none" && !value?.startsWith("embedded-artwork|"), "Unicode image filenames must normalize and apply to artwork");
  const audio = path.join(fixture.directory, "Dropped track.mp3");
  copyFileSync(fixture.fixturePath, audio);
  await drop([artwork, audio], 'td.cell[data-key="title"]');
  await browser.waitForText("#track-count", "7 tracks");
  await waitForStatus(browser, "Loaded 1 track after scanning 1 file.");
  const folder = path.join(fixture.directory, "Dropped folder");
  mkdirSync(folder);
  for (const name of ["First.mp3", "Second.mp3"]) copyFileSync(fixture.fixturePath, path.join(folder, name));
  await drop([folder], "#grid-wrap");
  await browser.waitForText("#track-count", "9 tracks");
  await waitForStatus(browser, "Loaded 2 tracks after scanning 2 files.");
  for (const track of fixture.trackFixtures) assert.equal(fixture.read(track.path).audioHash, track.audioHash);
  for (const file of [audio, path.join(folder, "First.mp3"), path.join(folder, "Second.mp3")]) assert.equal(fixture.read(file).audioHash, fixture.audioHash);
}

export async function runAuthoritativeArtwork(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const selector = 'tr[data-row="0"] td[data-key="coverPath"]';
  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath, selector);
    await browser.waitForText("#dirty-count", "1 unsaved track");
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");
    await browser.waitForText("#dirty-count", "0 unsaved tracks");
  }
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0)', [selector]), 15000, "Original artwork must be visible before the external replacement");
  const factories = {mp3: createFixture, m4a: createM4aFixture, flac: createFlacFixture};
  const external = factories[fixture.extension]();
  try {
    assert.equal(external.read(external.fixturePath).audioHash, fixture.read(fixture.fixturePath).audioHash);
    copyFileSync(external.fixturePath, fixture.fixturePath);
    if (fixture.extension === "flac") {
      // The base FLAC fixture includes two pictures even without withArtwork.
      const contents = readFileSync(fixture.fixturePath);
      const blocks = [];
      let offset = 4, last = false;
      while (!last) {
        const type = contents[offset] & 0x7f;
        last = Boolean(contents[offset] & 0x80);
        const length = contents.readUIntBE(offset + 1, 3);
        if (type !== 6) {
          const block = Buffer.from(contents.subarray(offset, offset + 4 + length));
          block[0] = type;
          blocks.push(block);
        }
        offset += 4 + length;
      }
      blocks.at(-1)[0] |= 0x80;
      writeFileSync(fixture.fixturePath, Buffer.concat([contents.subarray(0, 4), ...blocks, contents.subarray(offset)]));
    }
  } finally { removeFixtureDirectory(external.directory); }
  await edit(browser, 0, "title", "Keep Vauta text");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#status", "Saved 1 track.");
  assert.equal(fixture.read(fixture.fixturePath).artwork.length, 0);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Keep Vauta text");
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  await browser.waitUntil(async () => await browser.executeSync('const cell = document.querySelector(arguments[0]); return !cell.querySelector("img") && cell.querySelector(".cover-placeholder")?.getAttribute("aria-label") === "No cover art"', [selector]), 5000, "Vauta must stop displaying externally removed artwork");
  await waitForDocumentEdited(browser, false);
}

export async function runAuthoritativeArtworkReplacement(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const selector = 'tr[data-row="0"] td[data-key="coverPath"]';
  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath, selector);
    await browser.waitForText("#dirty-count", "1 unsaved track");
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");
    await browser.waitForText("#dirty-count", "0 unsaved tracks");
    await waitForDocumentEdited(browser, false);
  }
  const original = readFileSync(fixture.fixturePath);
  const originalHashes = fixture.read(fixture.fixturePath).artwork.map(picture => picture.hash);
  // Prepare a valid replacement with Vauta's writer, then reopen the original.
  // The later external copy therefore changes artwork without changing audio.
  await dropArtwork(browser, fixture.replacementArtworkPath, selector);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await waitForDocumentEdited(browser, true);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  await browser.waitForText("#dirty-count", "0 unsaved tracks");
  await waitForDocumentEdited(browser, false);
  const replacement = readFileSync(fixture.fixturePath);
  const replacementHashes = fixture.read(fixture.fixturePath).artwork.map(picture => picture.hash);
  assert.notDeepEqual(replacementHashes, originalHashes);
  writeFileSync(fixture.fixturePath, original);
  await browser.click(selector);
  await browser.click("#remove-rows");
  await browser.waitForText("#track-count", "0 tracks");
  await emit(browser, "open-paths", [fixture.fixturePath]);
  await browser.waitForText("#track-count", "1 track");
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0)', [selector]), 15000, "The reopened original artwork must be visible");
  const originalPreview = await browser.attribute(`${selector} img`, "src");
  writeFileSync(fixture.fixturePath, replacement);
  const later = new Date(Date.now() + 5000);
  utimesSync(fixture.fixturePath, later, later);
  await edit(browser, 0, "title", "Keep text with new disk artwork");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 0 tracks; 1 remains unsaved.");
  await browser.click("#save-error-list button");
  await browser.waitForText("#status", "Saved 1 track.");
  const result = fixture.read(fixture.fixturePath);
  assert.deepEqual(result.artwork.map(picture => picture.hash), replacementHashes);
  assert.equal(result.tags.TIT2, "Keep text with new disk artwork");
  assert.equal(result.audioHash, fixture.audioHash);
  await browser.waitUntil(async () => await browser.executeSync('const image = document.querySelector(arguments[0] + " img"); return Boolean(image?.complete && image.naturalWidth > 0 && image.getAttribute("src") !== arguments[1])', [selector, originalPreview]), 15000, "Vauta must load the replacement disk artwork into its preview");
  await waitForDocumentEdited(browser, false);
}
