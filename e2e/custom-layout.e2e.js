import assert from "node:assert/strict";

import { chooseLayout } from "./journey-helpers.js";

const invoke = (browser, command, args) => browser.executeAsync(`
  const done = arguments[arguments.length - 1];
  window.__TAURI__.core.invoke(arguments[0], arguments[1])
    .then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));
`, [command, args]);
const settle = browser => browser.executeAsync("const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(() => done()));");
const dialogOpen = browser => browser.executeSync('return !document.querySelector("#custom-layout-modal").classList.contains("hidden");');

async function openDialog(browser) {
  await browser.executeSync('document.querySelector("#edit-custom-layout").click();');
  await browser.waitUntil(async () => dialogOpen(browser), 3000, "Edit… opens the Custom layout dialog");
  await settle(browser);
}

async function setTheme(browser, theme) {
  await browser.executeSync(`
    const control = document.querySelector('#dark-mode input[value="' + arguments[0] + '"]');
    control.checked = true;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  `, [theme]);
}

// Lyrics opened in the last visible row grows over the rows below it. The grid
// scrolls just enough to show the whole editor, and the editor stays inside its
// own column, so a pinned Filename column never covers it. The Custom layout
// dialog stays centered and reachable in the smallest window at 150% zoom.
export async function runCustomLayoutGeometry(browser) {
  await browser.waitForText("#track-count", "30 tracks");
  await browser.click("#settings-action");
  await chooseLayout(browser, "custom");
  await openDialog(browser);
  for (const field of ["comment", "lyrics"]) await browser.click(`#custom-layout-groups input[value="${field}"]`);
  await browser.click("#custom-layout-done");

  const lyrics = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");
  const openLyrics = async (row, value = lyrics) => {
    const selector = `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="lyrics"]`;
    await browser.click(selector);
    await browser.pressEnter();
    await browser.waitForElement(`${selector} textarea`);
    await browser.executeSync(`
      const editor = document.querySelector(arguments[0] + " textarea");
      editor.value = arguments[1];
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    `, [selector, value]);
    await settle(browser);
    return browser.executeSync(`
      const editor = document.querySelector("textarea.cell-editor");
      const r = editor.getBoundingClientRect();
      const grid = document.querySelector("#grid-wrap");
      const g = grid.getBoundingClientRect();
      // Header cells are sticky; the header row itself scrolls away.
      const header = document.querySelector("#track-grid thead th").getBoundingClientRect();
      return { rows: editor.rows, fits: editor.scrollHeight <= editor.clientHeight + 1, top: r.top, bottom: r.bottom, left: r.left, right: r.right,
        gridBottom: g.top + grid.clientHeight, headerBottom: header.bottom };
    `);
  };

  await browser.executeSync('const grid = document.querySelector("#grid-wrap"); grid.scrollTop = grid.scrollHeight;');
  await settle(browser);
  const lastRow = await browser.executeSync('return Math.max(...[...document.querySelectorAll("#track-grid tbody tr[data-row]")].map(row => Number(row.dataset.row)));');
  const bottom = await openLyrics(lastRow);
  assert.equal(bottom.rows, 12);
  assert(bottom.bottom <= bottom.gridBottom + 1, `The last row's editor must be fully visible: ${JSON.stringify(bottom)}`);
  assert(bottom.top >= bottom.headerBottom - 1, `Revealing the editor must not push its cell under the header: ${JSON.stringify(bottom)}`);
  await browser.pressEscape();
  // A long value without line breaks grows with its wrapped lines too.
  const wrapped = await openLyrics(lastRow, "word ".repeat(120).trim());
  assert(wrapped.rows > 1, `A wrapped value must open taller than one row: ${JSON.stringify(wrapped)}`);
  assert(wrapped.fits || wrapped.rows === 15, `The editor must grow to show its wrapped lines: ${JSON.stringify(wrapped)}`);
  await browser.pressEscape();

  await invoke(browser, "set_e2e_zoom_window_size", { width: 960, height: 600 });
  await browser.executeSync(`
    const header = document.querySelector('#track-grid th[data-column="filename"]');
    const rect = header.getBoundingClientRect();
    header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 10 }));
  `);
  await browser.waitForElement('#column-context-menu [role="menuitem"]');
  await browser.click('#column-context-menu [role="menuitem"]');
  await browser.executeSync(`
    const grid = document.querySelector("#grid-wrap");
    grid.scrollTop = 0;
    const cell = document.querySelector('#track-grid tbody tr[data-row="1"] td.cell[data-key="lyrics"]');
    const pin = document.querySelector('#track-grid th[data-column="filename"]').getBoundingClientRect();
    grid.scrollLeft += cell.getBoundingClientRect().right - pin.left + 60;
  `);
  await settle(browser);
  const beside = await openLyrics(1);
  const pinned = await browser.executeSync('return document.querySelector(\'#track-grid th[data-column="filename"]\').getBoundingClientRect().left;');
  assert(beside.right <= pinned + 1, `The editor must stay left of the pinned Filename column: ${JSON.stringify({ ...beside, pinned })}`);
  await browser.pressEscape();

  await invoke(browser, "set_e2e_zoom_window_size", { width: 960, height: 480 });
  for (const theme of ["light", "dark"]) {
    await setTheme(browser, theme);
    assert.equal(await invoke(browser, "set_zoom", { percent: 150 }), null);
    await openDialog(browser);
    await browser.executeSync('const card = document.querySelector("#custom-layout-modal .modal-card"); card.scrollTop = card.scrollHeight;');
    await settle(browser);
    const layout = await browser.executeSync(`
      const card = document.querySelector("#custom-layout-modal .modal-card");
      const r = card.getBoundingClientRect();
      const done = document.querySelector("#custom-layout-done");
      const d = done.getBoundingClientRect();
      return { left: r.left, right: innerWidth - r.right, top: r.top, bottom: innerHeight - r.bottom,
        horizontalOverflow: card.scrollWidth > card.clientWidth + 1,
        doneReachable: document.elementFromPoint(d.left + d.width / 2, d.top + d.height / 2) === done };
    `);
    assert(Math.abs(layout.left - layout.right) <= 1 && layout.left >= 0 && layout.top >= 0 && layout.bottom >= 0,
      `The dialog must fit centered (${theme}): ${JSON.stringify(layout)}`);
    assert.equal(layout.horizontalOverflow, false, theme);
    assert.equal(layout.doneReachable, true, `Done must be reachable by scrolling (${theme})`);
    await browser.click("#custom-layout-done");
    assert.equal(await dialogOpen(browser), false);
  }
  await setTheme(browser, "light");
  assert.equal(await invoke(browser, "set_zoom", { percent: 100 }), null);
  await invoke(browser, "set_e2e_zoom_window_size", { width: 1240, height: 720 });
}
