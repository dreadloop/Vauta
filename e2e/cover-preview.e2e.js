import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { dropArtwork, reopenTrack } from "./artwork.e2e.js";
import { invoke } from "./journey-helpers.js";

const coverCell = '#track-grid tbody tr[data-row="0"] td.cell[data-key="coverPath"]';
const LARGE_SIZE = 300;
const GRID_THUMBNAIL_LIMIT = 128;

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

// Larger than the 128-pixel grid thumbnail, so the dialog's natural size tells
// the full-quality cover apart from the thumbnail the grid shows.
function syntheticPng(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x += 1) {
      row[1 + x * 3] = (x * 255 / size) | 0;
      row[2 + x * 3] = (y * 255 / size) | 0;
      row[3 + x * 3] = ((x ^ y) * 7) & 0xff;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// convertFileSrc encodes the whole path into one URL segment.
function fileFromAssetUrl(src) {
  return decodeURIComponent(new URL(src).pathname.slice(1));
}

async function openCoverMenu(browser) {
  const opened = await browser.executeSync(`
    const cell = document.querySelector(arguments[0]);
    const rect = cell.getBoundingClientRect();
    cell.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: rect.left + 8, clientY: rect.top + 8,
    }));
    return true;
  `, [coverCell]);
  assert.equal(opened, true);
  await browser.waitForElement("#cell-context-menu:not(.hidden)");
}

async function previewFromContextMenu(browser) {
  await openCoverMenu(browser);
  await browser.click('#cell-context-menu [data-action="preview"]');
}

async function previewFromKeyboard(browser) {
  await browser.click(coverCell);
  // The WebDriver plugin drops the Shift flag of special keys, so dispatch the
  // keydown that the grid handles for the keyboard context-menu shortcut.
  await browser.executeSync(`
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key: "F10", shiftKey: true, bubbles: true, cancelable: true}));
  `);
  await browser.waitForElement("#cell-context-menu:not(.hidden)");
  await browser.waitUntil(
    async () => await browser.executeSync("return document.activeElement?.dataset.action;") === "preview",
    5_000,
    "Expected the context menu to focus Preview first",
  );
  // Synthetic key events have no default action, so click the focused item as a
  // native Enter press on a button would.
  await browser.executeSync("document.activeElement.click();");
}

async function previewState(browser) {
  return browser.executeSync(`
    const modal = document.querySelector("#cover-preview-modal");
    const image = document.querySelector("#cover-preview-image");
    return {
      open: !modal.classList.contains("hidden"),
      imageShown: !image.classList.contains("hidden"),
      hasSrc: image.hasAttribute("src"),
      src: image.src,
      alt: image.alt,
      loaded: image.complete && image.naturalWidth > 0,
      width: image.naturalWidth,
      height: image.naturalHeight,
      saveDisabled: document.querySelector("#extract-cover-preview").disabled,
      focus: document.activeElement?.id ?? "",
    };
  `);
}

async function waitForPreviewImage(browser) {
  await browser.waitUntil(async () => {
    const state = await previewState(browser);
    return state.open && state.imageShown && state.loaded;
  }, 15_000, "Expected the cover preview to show its image");
  return previewState(browser);
}

async function expectPreviewClosed(browser) {
  await browser.waitUntil(async () => !(await previewState(browser)).open, 5_000, "Expected the cover preview to close");
  const state = await previewState(browser);
  assert.equal(state.hasSrc, false, "A closed preview must not keep its image");
  assert.equal(state.saveDisabled, true, "A closed preview must disable Save cover art");
  assert.equal(state.focus, "grid-wrap", "Closing the preview returns focus to the grid");
}

async function embedLargeArtwork(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const source = path.join(fixture.directory, "Large artwork.png");
  writeFileSync(source, syntheticPng(LARGE_SIZE));
  await dropArtwork(browser, source);
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.audioHash, fixture.audioHash);
  const large = saved.artwork.filter(picture => picture.dimensions?.width === LARGE_SIZE);
  assert.equal(large.length, 1, "Exactly one embedded cover is the large artwork");
  await reopenTrack(browser, fixture.fixturePath);
  await browser.waitUntil(async () => await browser.executeSync(`
    const image = document.querySelector(arguments[0] + " img.cover");
    return Boolean(image?.complete && image.naturalWidth > 0);
  `, [coverCell]), 15_000, "Expected the grid thumbnail to load");
  return large[0];
}

export async function runCoverPreview(browser, fixture) {
  const embedded = await embedLargeArtwork(browser, fixture);
  const thumbnail = await browser.executeSync(`
    const image = document.querySelector(arguments[0] + " img.cover");
    return {src: image.src, width: image.naturalWidth};
  `, [coverCell]);
  assert.match(path.basename(fileFromAssetUrl(thumbnail.src)), /^thumbnail-/);
  assert(thumbnail.width <= GRID_THUMBNAIL_LIMIT, "The grid shows a small thumbnail");

  // Context menu with the pointer, closed by the close button.
  await previewFromContextMenu(browser);
  const shown = await waitForPreviewImage(browser);
  const shownFile = fileFromAssetUrl(shown.src);
  assert.doesNotMatch(path.basename(shownFile), /^thumbnail-/, "The dialog must not show the grid thumbnail");
  assert.equal(shown.saveDisabled, false, "The preview enables Save cover art");
  assert.equal(shown.width, LARGE_SIZE);
  assert.equal(shown.height, LARGE_SIZE);
  assert.equal(sha256(readFileSync(shownFile)), embedded.hash, "The dialog shows the track's embedded artwork bytes");
  assert.match(shown.alt, /^Cover art for \S/);
  // The dialog moves focus on the next animation frame, which a cached image can
  // beat, so wait for the focus instead of reading it with the loaded image.
  // Focus starts on the card, so no button shows a ring and Space can close it.
  await browser.waitUntil(
    async () => (await previewState(browser)).focus === "cover-preview-card",
    5_000,
    "Expected the dialog to focus its cover card",
  );
  // With one track the step arrows are hidden, so Tab reaches the three card buttons in order.
  for (const id of ["close-cover-preview", "replace-cover-preview", "extract-cover-preview"]) {
    await browser.pressTab();
    assert.equal((await previewState(browser)).focus, id, `${id} is reachable by keyboard`);
  }
  await browser.click("#cover-preview-image");
  assert.equal((await previewState(browser)).open, true, "A click on the image keeps the preview open");
  await browser.click("#close-cover-preview");
  await expectPreviewClosed(browser);

  // Keyboard: Shift+F10 opens the menu, Enter chooses Preview, Escape closes.
  await previewFromKeyboard(browser);
  const keyboardShown = await waitForPreviewImage(browser);
  assert.equal(fileFromAssetUrl(keyboardShown.src), shownFile, "The same cover opens again without a second copy");
  await browser.pressEscape();
  await expectPreviewClosed(browser);
  assert.equal(await browser.attribute(coverCell, "aria-selected"), "true", "Escape closes the preview without clearing the selection");

  // A click on the backdrop outside the card closes it.
  await previewFromContextMenu(browser);
  await waitForPreviewImage(browser);
  // The plugin's pointer actions emit mouse events only, and the backdrop closes on pointerdown.
  const backdropHit = await browser.executeSync(`
    const target = document.elementFromPoint(8, 8);
    target?.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 8, clientY: 8,
    }));
    return target?.id;
  `);
  assert.equal(backdropHit, "cover-preview-modal");
  await expectPreviewClosed(browser);

  // Unsaved replacement artwork: the preview shows what Save would write.
  await dropArtwork(browser, fixture.replacementArtworkPath, coverCell);
  await browser.waitForText("#dirty-count", "1 unsaved track");
  await previewFromContextMenu(browser);
  const pending = await waitForPreviewImage(browser);
  const pendingFile = fileFromAssetUrl(pending.src);
  assert.doesNotMatch(path.basename(pendingFile), /^thumbnail-/);
  assert.equal(pending.width, 96, "An unsaved replacement previews instead of the embedded cover");
  assert.equal(pending.height, 96);
  const pendingHash = sha256(readFileSync(pendingFile));
  assert.notEqual(pendingHash, embedded.hash);
  await browser.pressEscape();
  await expectPreviewClosed(browser);
  const unchanged = fixture.read(fixture.fixturePath);
  assert.equal(unchanged.artwork.some(picture => picture.hash === embedded.hash), true, "Previewing does not change the file");
  assert.equal(unchanged.audioHash, fixture.audioHash);

  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");
  const saved = fixture.read(fixture.fixturePath);
  const replacement = saved.artwork.filter(picture => picture.dimensions?.width === 96);
  assert.equal(replacement.length, 1);
  assert.equal(replacement[0].hash, pendingHash, "Save wrote exactly the bytes the preview showed");
  assert.equal(saved.audioHash, fixture.audioHash);

  await previewFromContextMenu(browser);
  const afterSave = await waitForPreviewImage(browser);
  assert.equal(afterSave.width, 96);
  assert.equal(sha256(readFileSync(fileFromAssetUrl(afterSave.src))), replacement[0].hash);
  await browser.click("#close-cover-preview");
  await expectPreviewClosed(browser);
}

function exportedFiles(directory) {
  return readdirSync(directory).sort();
}

export async function runCoverExtraction(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  if (fixture.seedArtwork) {
    await dropArtwork(browser, fixture.originalArtworkPath, coverCell);
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");
    fixture.originalArtworkHash = fixture.read(fixture.fixturePath).artwork[0].hash;
    await reopenTrack(browser, fixture.fixturePath);
  }
  const embedded = fixture.read(fixture.fixturePath).artwork.find(picture => picture.hash === fixture.originalArtworkHash);
  assert(embedded, "The fixture embeds the original artwork");
  const extension = { "image/png": "png", "image/jpeg": "jpg" }[embedded.mimeType];
  assert(extension, `Unexpected embedded artwork type ${embedded.mimeType}`);
  await browser.waitUntil(async () => await browser.executeSync(`
    const image = document.querySelector(arguments[0] + " img.cover");
    return Boolean(image?.complete && image.naturalWidth > 0);
  `, [coverCell]), 15_000, "Expected the grid thumbnail to load");

  const audioBefore = readFileSync(fixture.fixturePath);
  const modifiedBefore = statSync(fixture.fixturePath).mtimeMs;
  const chooseDirectory = async directory => invoke(browser, "set_e2e_cover_export_path", { directory });
  const extractFromMenu = async () => {
    await openCoverMenu(browser);
    await browser.click('#cell-context-menu [data-action="extract-cover"]');
  };
  const assertExported = directory => {
    assert.deepEqual(exportedFiles(directory), [`cover.${extension}`], "The export is named after the artwork format");
    const bytes = readFileSync(path.join(directory, `cover.${extension}`));
    assert.equal(sha256(bytes), embedded.hash, "The export holds the embedded artwork bytes unchanged");
    const signature = extension === "png" ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff];
    assert.deepEqual([...bytes.subarray(0, signature.length)], signature);
    if (extension === "png") {
      assert(bytes.equals(readFileSync(new URL("./original-artwork.png", import.meta.url))));
    }
  };

  // A cancelled Save dialog writes nothing and reports nothing.
  await chooseDirectory(null);
  await previewFromContextMenu(browser);
  const previewed = await waitForPreviewImage(browser);
  const sourcePath = fileFromAssetUrl(previewed.src);
  const baseline = await browser.text("#status");
  await browser.click("#extract-cover-preview");
  assert.equal(await invoke(browser, "extract_cover_art", { sourcePath }), null, "A cancelled dialog resolves to no destination");
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(await browser.text("#status"), baseline, "A cancelled dialog does not claim a save");
  await browser.pressEscape();
  await expectPreviewClosed(browser);
  await extractFromMenu();
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(await browser.text("#status"), baseline);

  // An unwritable destination reports the failure and leaves no file.
  const missing = path.join(fixture.directory, "missing");
  await chooseDirectory(missing);
  await extractFromMenu();
  await browser.waitUntil(
    async () => (await browser.text("#status")).startsWith("Could not save cover art to"),
    5_000,
    "Expected a failed export to report it",
  );
  assert.match(await browser.text("#status"), /missing/);
  assert.equal(existsSync(missing), false);

  // Save cover art… in the context menu.
  const fromMenu = path.join(fixture.directory, "export-menu");
  mkdirSync(fromMenu);
  await chooseDirectory(fromMenu);
  await extractFromMenu();
  await browser.waitForText("#status", "Saved cover art.");
  assertExported(fromMenu);

  // The same command from the preview's own button.
  const fromPreview = path.join(fixture.directory, "export-preview");
  mkdirSync(fromPreview);
  await chooseDirectory(fromPreview);
  await previewFromContextMenu(browser);
  await waitForPreviewImage(browser);
  await browser.click("#extract-cover-preview");
  await browser.waitUntil(
    () => existsSync(path.join(fromPreview, `cover.${extension}`)),
    5_000,
    "Expected the preview button to export the cover",
  );
  await browser.waitForText("#status", "Saved cover art.");
  assertExported(fromPreview);
  assert.equal((await previewState(browser)).open, true, "Saving from the preview keeps it open");
  await browser.click("#close-cover-preview");
  await expectPreviewClosed(browser);

  // Extraction only reads: the audio file is untouched.
  assert(readFileSync(fixture.fixturePath).equals(audioBefore), "Extraction must not rewrite the audio file");
  assert.equal(statSync(fixture.fixturePath).mtimeMs, modifiedBefore);
  assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  await browser.waitForText("#dirty-count", "0 unsaved tracks");
}
