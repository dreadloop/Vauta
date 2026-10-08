import assert from "node:assert/strict";

const cell = key => `#track-grid tbody tr[data-track-id] td.cell[data-key="${key}"]`;

async function chooseLayout(browser, layout) {
  await browser.executeSync(`
    const select = document.querySelector("#tag-layout");
    select.value = arguments[0];
    select.dispatchEvent(new Event("change", { bubbles: true }));
  `, [layout]);
  await browser.waitUntil(async () => await browser.executeSync(`
    return document.querySelector("#tag-layout").value === arguments[0]
      && localStorage.getItem("vauta-tag-layout") === arguments[0];
  `, [layout]), 2_000, `Expected ${layout} layout to be applied`);
}

async function editCell(browser, key, value) {
  await browser.click(cell(key));
  await browser.pressEnter();
  const input = await browser.waitForElement(`${cell(key)} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
}

async function headerLabels(browser) {
  return browser.executeSync(`return [...document.querySelectorAll("#track-grid thead th")].map(header => header.textContent.trim());`);
}

export async function runMetadataLayouts(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  const previousLayout = await browser.executeSync(`return localStorage.getItem("vauta-tag-layout");`);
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
      {value: "spotify", disabled: false}, {value: "appleMusic", disabled: false},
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
  } finally {
    await browser.executeSync(`
      if (arguments[0] === null) localStorage.removeItem("vauta-tag-layout");
      else localStorage.setItem("vauta-tag-layout", arguments[0]);
    `, [previousLayout]);
  }
}
