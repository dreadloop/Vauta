import assert from "node:assert/strict";

import { chooseLayout } from "./journey-helpers.js";

const cell = key => `#track-grid tbody tr[data-track-id] td.cell[data-key="${key}"]`;

async function editCell(browser, key, value) {
  await browser.click(cell(key));
  await browser.pressEnter();
  const input = await browser.waitForElement(`${cell(key)} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
}

async function headerLabels(browser) {
  return browser.executeSync(`return [...document.querySelectorAll("#track-grid thead th")].map(header => (header.querySelector(".column-sort-label") ?? header).textContent.trim());`);
}

export async function runMetadataLayouts(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const previousLayout = await browser.executeSync(`return localStorage.getItem("vauta-tag-layout");`);
  const previousCustom = await browser.executeSync(`
    const stored = localStorage.getItem("vauta-custom-layout");
    localStorage.removeItem("vauta-custom-layout");
    return stored;
  `);
  try {
    await chooseLayout(browser, "spotify");
    assert.deepEqual(await headerLabels(browser), ["#", "Art", "Title", "Artist", "Album", "Filename"]);
    assert.equal(await browser.executeSync(`return document.querySelector(${JSON.stringify(cell("albumArtist"))}) === null;`), true);

    await browser.click("#settings-action");
    const settings = await browser.executeSync(`return {
      selected: document.querySelector("#tag-layout").value,
      layouts: [...document.querySelector('#tag-layout').options].map(option => ({value: option.value, disabled: option.disabled})),
      panelInViewport: (() => {
        const rect = document.querySelector("#settings-panel").getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
      })(),
    };`);
    assert.deepEqual(settings, { selected: "spotify", layouts: [
      {value: "spotify", disabled: false}, {value: "appleMusic", disabled: false}, {value: "custom", disabled: false},
    ], panelInViewport: true });

    await chooseLayout(browser, "appleMusic");
    assert.deepEqual(await headerLabels(browser), ["#", "Art", "Title", "Artist", "Album Artist", "Album", "Genre", "Track #", "Filename"]);
    assert.equal(await browser.text(cell("albumArtist")), "Original album artist");
    assert.equal(await browser.text(cell("genre")), "Original genre");
    assert.equal(await browser.text(cell("trackNumber")), "3");
    assert.equal(await browser.executeSync(`return document.querySelector("#track-grid").scrollWidth >= document.querySelector("#grid-wrap").clientWidth;`), true);
    await browser.pressEscape();

    await editCell(browser, "albumArtist", "Updated album artist");
    await browser.waitForText(cell("albumArtist"), "Updated album artist");
    await browser.click("#settings-action");
    await chooseLayout(browser, "spotify");
    assert.equal(await browser.executeSync(`return document.querySelector(${JSON.stringify(cell("albumArtist"))}) === null;`), true);
    await browser.waitForText("#dirty-count", "1 unsaved track");
    await chooseLayout(browser, "appleMusic");
    await browser.waitForText(cell("albumArtist"), "Updated album artist");
    await browser.pressEscape();

    await editCell(browser, "genre", "Updated genre");
    await browser.waitForText(cell("genre"), "Updated genre");
    await editCell(browser, "trackNumber", "0004");
    await browser.waitForText(cell("trackNumber"), "4");
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 1 track.");

    const saved = fixture.read(fixture.fixturePath);
    assert.equal(saved.tags.TPE2, "Updated album artist");
    assert.equal(saved.tags.TCON, "Updated genre");
    assert.equal(saved.tags.TRCK, "4/12");
    assert.equal(saved.audioHash, fixture.audioHash);

    await browser.click("#tools-menu-action");
    await browser.click("#clean-list");
    await browser.waitForText("#track-count", "0 tracks");
    const reopenError = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      window.__TAURI__.event.emit("open-paths", [arguments[0]])
        .then(() => done(null), error => done(String(error)));
    `, [fixture.fixturePath]);
    assert.equal(reopenError, null);
    await browser.waitForText("#track-count", "1 track");
    assert.equal(await browser.text(cell("albumArtist")), "Updated album artist");
    assert.equal(await browser.text(cell("genre")), "Updated genre");
    assert.equal(await browser.text(cell("trackNumber")), "4");

    await runCustomLayout(browser, fixture);
  } finally {
    await browser.executeSync(`
      for (const [key, value] of [["vauta-tag-layout", arguments[0]], ["vauta-custom-layout", arguments[1]]]) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    `, [previousLayout, previousCustom]);
  }
}

// Custom starts from the Apple Music columns, and Edit… appears only while
// Custom is active. Each checkbox applies at once, and values follow their
// field's rules.
async function runCustomLayout(browser, fixture) {
  const editRowHidden = () => browser.executeSync(`return document.querySelector("#custom-layout-row").classList.contains("hidden");`);
  assert.equal(await editRowHidden(), true);
  await browser.click("#settings-action");
  await chooseLayout(browser, "custom");
  assert.equal(await browser.executeSync(`return document.querySelector("#custom-layout-modal").classList.contains("hidden");`), true,
    "choosing Custom does not open the dialog");
  assert.deepEqual(await headerLabels(browser), ["#", "Art", "Title", "Artist", "Album Artist", "Album", "Genre", "Track #", "Filename"]);
  assert.equal(await editRowHidden(), false);
  await browser.click("#edit-custom-layout");
  await browser.waitUntil(async () => browser.executeSync(
    `return !document.querySelector("#custom-layout-modal").classList.contains("hidden");`,
  ), 2_000, "Edit… opens the Custom layout dialog");
  const checked = () => browser.executeSync(`return [...document.querySelectorAll("#custom-layout-groups input:checked")].map(input => input.value);`);
  assert.deepEqual(await checked(), ["artist", "albumArtist", "album", "genre", "trackNumber"]);
  for (const field of ["year", "composer", "comment", "compilation"]) {
    await browser.click(`#custom-layout-groups input[value="${field}"]`);
  }
  assert.deepEqual(await headerLabels(browser), [
    "#", "Art", "Title", "Artist", "Album Artist", "Album", "Genre", "Year", "Track #", "Composer", "Comment", "Compilation", "Filename",
  ], "each checkbox applies before the dialog closes");
  await browser.click("#custom-layout-done");
  assert.equal(await browser.executeSync(`return document.querySelector("#custom-layout-modal").classList.contains("hidden");`), true);
  assert.deepEqual(JSON.parse(await browser.executeSync(`return localStorage.getItem("vauta-custom-layout");`)),
    ["artist", "albumArtist", "album", "genre", "year", "trackNumber", "composer", "comment", "compilation"]);

  await editCell(browser, "year", "May 1997");
  await browser.waitForText("#status", "Year must be blank, a year such as 1997, or a date such as 1997-05-12.");
  assert.equal(await browser.attribute(`${cell("year")} input`, "aria-invalid"), "true");
  await browser.pressEscape();
  await editCell(browser, "year", "1997-05-12");
  await editCell(browser, "composer", "Writer A, Writer B");
  // Shift+Enter adds a line in Comment's editor; Enter saves it.
  await browser.click(cell("comment"));
  await browser.pressEnter();
  const comment = await browser.waitForElement(`${cell("comment")} textarea`);
  await browser.clear(comment);
  await browser.sendKeys(comment, "Ripped from vinyl");
  // The driver's keyboard does not report Shift with Enter, and its events
  // are untrusted, so they cannot type a line break. Send the Shift+Enter
  // keydown the editor handles, then add the line break it would type.
  const stillEditing = await browser.executeSync(`
    const editor = document.querySelector(arguments[0]);
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
    if (!editor.isConnected) return false;
    editor.value += "\\nSide B";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  `, [`${cell("comment")} textarea`]);
  assert.equal(stillEditing, true, "Shift+Enter keeps the editor open");
  await browser.pressEnter();
  await browser.waitForText(cell("comment"), "Ripped from vinyl ↵ Side B");
  await editCell(browser, "compilation", "y");
  await browser.waitForText(cell("compilation"), "Yes");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");

  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TDRC, "1997-05-12");
  assert.equal(saved.tags.TCOM, "Writer A, Writer B", "a list of names is saved as typed, as one value");
  assert.equal(saved.tags.TCMP, "1");
  assert.equal(saved.tags.TPE2, "Updated album artist", "fields outside the edit keep their saved values");
  assert.equal(saved.audioHash, fixture.audioHash);
  assert.equal(await browser.text(cell("comment")), "Ripped from vinyl ↵ Side B");
}
