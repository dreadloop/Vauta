import assert from "node:assert/strict";

const cell = (row, key) => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="${key}"]`;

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

async function addToSelection(browser, selector) {
  const selected = await browser.executeSync(`
    const element = document.querySelector(arguments[0]);
    if (!element) return false;
    element.dispatchEvent(new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true
    }));
    return true;
  `, [selector]);
  assert.equal(selected, true, `Could not select ${selector}`);
}

async function selectCells(browser, selectors) {
  await browser.click(selectors[0]);
  for (const selector of selectors.slice(1)) await addToSelection(browser, selector);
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

async function setFindField(browser, field) {
  const changed = await browser.executeSync(`
    const select = document.querySelector("#find-field");
    if (!select) return false;
    select.value = arguments[0];
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  `, [field]);
  assert.equal(changed, true);
}

async function setText(browser, selector, value) {
  const input = await browser.waitForElement(selector);
  await browser.clear(input);
  await browser.sendKeys(input, value);
}

async function reopenTracks(browser, paths) {
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", arguments[0])
      .then(() => done(null), error => done(String(error)));
  `, [paths]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "3 tracks");
}

export async function runFindEmpty(browser, fixture) {
  await browser.waitForText("#track-count", "3 tracks");
  const previousLayout = await browser.executeSync(`return localStorage.getItem("vauta-tag-layout");`);
  try {
    await chooseLayout(browser, "appleMusic");

    // The MP3 fixture has no Genre; clear the M4A and FLAC values so the fill
    // covers every supported format.
    await selectCells(browser, [cell(1, "genre"), cell(2, "genre")]);
    assert.equal(await openContextMenu(browser, cell(1, "genre")), true);
    await browser.waitForText('#cell-context-menu [data-action="clear"] [data-label]', "Clear selected values");
    await browser.click('#cell-context-menu [data-action="clear"]');
    await browser.waitUntil(
      async () => await browser.text(cell(1, "genre")) === "" && await browser.text(cell(2, "genre")) === "",
      5_000,
      "Expected the selected Genre values to clear",
    );
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 2 tracks.");
    for (const path of fixture.fixturePaths) {
      assert.equal((fixture.read(path).tags.TCON || "").trim(), "", `Expected a blank Genre in ${path}`);
    }

    await browser.pressShortcut("f");
    await browser.waitForElement("#find-query");
    await setText(browser, "#find-query", "Original genre");
    await browser.click("#toggle-replace");
    await browser.click("#find-empty");
    assert.equal(await browser.attribute("#find-empty", "aria-pressed"), "true");
    const emptyPresentation = await browser.executeSync(`
      const query = document.querySelector("#find-query");
      const matchCase = document.querySelector("#find-match-case");
      return {
        queryDisabled: query.disabled,
        matchDisabled: matchCase.disabled,
        queryHidden: query.classList.contains("hidden") || query.getClientRects().length === 0,
        matchHidden: matchCase.classList.contains("hidden") || matchCase.getClientRects().length === 0,
        queryValue: query.value,
        fillLabel: document.querySelector("#replace-label").textContent,
        fillPlaceholder: document.querySelector("#replace-query").placeholder,
        fillAndNext: document.querySelector("#replace-current").textContent,
        fillAll: document.querySelector("#replace-all").textContent,
        filenameDisabled: document.querySelector('#find-field option[value="filename"]').disabled,
        fillAllDisabled: document.querySelector("#replace-all").disabled,
        fillAllTitle: document.querySelector("#replace-all").title,
      };
    `);
    assert.deepEqual(emptyPresentation, {
      queryDisabled: true,
      matchDisabled: true,
      queryHidden: false,
      matchHidden: false,
      queryValue: "Original genre",
      fillLabel: "Fill",
      fillPlaceholder: "Fill text",
      fillAndNext: "Fill and next",
      fillAll: "Fill all (5)",
      filenameDisabled: true,
      fillAllDisabled: true,
      fillAllTitle: "Choose a field to fill",
    });
    await setFindField(browser, "genre");
    await browser.waitForText("#find-results", "1 of 3");
    assert.equal(await browser.executeSync('return document.querySelector("#find-empty").getAttribute("aria-pressed");'), "true");
    await setText(browser, "#replace-query", "Filled genre");
    await browser.waitForText("#replace-all", "Fill all (3)");
    await browser.waitForText("#replace-current", "Fill and next");
    assert.equal(await browser.executeSync('return document.querySelector("#replace-all").disabled;'), false);

    await browser.click("#replace-all");
    await browser.waitForText("#status", "Filled 3 fields across 3 tracks.");
    await browser.waitForText("#find-results", "No empty fields");
    for (const row of [0, 1, 2]) await browser.waitForText(cell(row, "genre"), "Filled genre");

    await browser.click("#undo-action");
    await browser.waitForText("#find-results", "1 of 3");
    for (const row of [0, 1, 2]) assert.equal(await browser.text(cell(row, "genre")), "");
    await browser.click("#redo-action");
    await browser.waitForText("#find-results", "No empty fields");
    for (const row of [0, 1, 2]) await browser.waitForText(cell(row, "genre"), "Filled genre");

    await browser.pressEscape();
    await browser.click("#save-all");
    await browser.waitForText("#status", "Saved 3 tracks.");
    const audioHashes = [fixture.audioHash, fixture.m4aAudioHash, fixture.flacAudioHash];
    fixture.fixturePaths.forEach((path, index) => {
      const saved = fixture.read(path);
      assert.equal(saved.tags.TCON, "Filled genre", `Wrong Genre in ${path}`);
      assert.equal(saved.audioHash, audioHashes[index], `Audio changed in ${path}`);
    });

    await reopenTracks(browser, fixture.fixturePaths);
    for (const row of [0, 1, 2]) await browser.waitForText(cell(row, "genre"), "Filled genre");
  } finally {
    await browser.executeSync(`
      if (arguments[0] === null) localStorage.removeItem("vauta-tag-layout");
      else localStorage.setItem("vauta-tag-layout", arguments[0]);
    `, [previousLayout]);
  }
}
