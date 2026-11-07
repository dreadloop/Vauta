import assert from "node:assert/strict";

import { chooseLayout, invoke } from "./journey-helpers.js";

const layoutKeys = { appleMusic: ["title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"], spotify: ["title", "artist", "album", "filename"] };

async function chooseTheme(browser, theme) {
  await browser.executeSync(`
    const control = document.querySelector('#dark-mode input[value="' + arguments[0] + '"]');
    control.checked = true;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  `, [theme]);
  await browser.waitUntil(async () => await browser.executeSync(
    `return document.documentElement.classList.contains("dark") === (arguments[0] === "dark");`, [theme]),
  2_000, `Expected the ${theme} theme`);
}

async function scrollGrid(browser, left) {
  await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    const grid = document.querySelector("#grid-wrap");
    grid.scrollLeft = arguments[0] === "end" ? grid.scrollWidth : arguments[0];
    requestAnimationFrame(() => requestAnimationFrame(() => done(null)));
  `, [left]);
}

// What the user sees at the grid's left edge: the topmost element at the Title
// column's x-position, over the first row and over the header.
function frozenTitleSnapshot(browser) {
  return browser.executeSync(`
    const grid = document.querySelector("#grid-wrap");
    const gridRect = grid.getBoundingClientRect();
    const header = document.querySelector('#track-grid th[data-column="title"]');
    const cell = document.querySelector('#track-grid tbody td.cell[data-key="title"]');
    const headerRect = header.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    const x = gridRect.left + Math.min(headerRect.width, cellRect.width) / 2;
    const rowHit = document.elementFromPoint(x, cellRect.top + cellRect.height / 2);
    const headerHit = document.elementFromPoint(x, headerRect.top + headerRect.height / 2);
    return {
      scrollLeft: grid.scrollLeft,
      scrollable: grid.scrollWidth > grid.clientWidth,
      frozen: document.querySelector("#track-grid").classList.contains("title-frozen"),
      stuck: document.querySelector("#track-grid").classList.contains("title-stuck"),
      maxScroll: grid.scrollWidth - grid.clientWidth,
      // A stuck header's offsetLeft is its stuck position, so use the column before it.
      titleOffset: header.previousElementSibling.offsetLeft + header.previousElementSibling.offsetWidth,
      headerLeft: headerRect.left - gridRect.left,
      cellLeft: cellRect.left - gridRect.left,
      rowHitKey: rowHit?.closest("td")?.dataset.key ?? null,
      rowHitRow: rowHit?.closest("tr")?.dataset.row ?? null,
      headerHitColumn: headerHit?.closest("th")?.dataset.column ?? null,
      background: getComputedStyle(cell).backgroundColor,
    };
  `);
}

function isOpaque(color) {
  return /^rgb\(/.test(color) || /^rgba\(.*,\s*1\)$/.test(color) || /\/\s*1\)$/.test(color);
}

async function checkScrolledToFilename(browser, layout, theme) {
  const context = `${layout} layout, ${theme} theme`;
  await scrollGrid(browser, 0);
  const start = await frozenTitleSnapshot(browser);
  assert.equal(start.scrollable, true, `The grid must scroll sideways in the ${context}`);
  assert.equal(start.frozen, true, `Title must be frozen in the ${context}`);
  assert.equal(start.stuck, false, `The divider stays normal until Title covers other columns (${context})`);
  assert(start.cellLeft > 0, `Title starts after the row number and Art (${context})`);

  await scrollGrid(browser, "end");
  const end = await frozenTitleSnapshot(browser);
  assert(end.scrollLeft > 0, `Expected the grid to scroll in the ${context}`);
  // A narrow layout may scroll less than Title's offset, so Title never reaches the edge.
  const expectedLeft = Math.max(0, end.titleOffset - end.scrollLeft);
  assert.equal(end.stuck, end.scrollLeft > end.titleOffset, `The divider strengthens only while Title covers other columns: ${JSON.stringify(end)} (${context})`);
  assert(Math.abs(end.headerLeft - expectedLeft) <= 1 && Math.abs(end.cellLeft - expectedLeft) <= 1, `Title must stick at the grid's left edge: ${JSON.stringify(end)} (${context})`);
  assert.equal(end.rowHitKey, "title", `A Title cell must be the topmost element at Title's x-position: ${JSON.stringify(end)} (${context})`);
  assert.equal(end.headerHitColumn, "title", `The Title header must stay above the other headers (${context})`);
  assert(isOpaque(end.background), `Title cells must have an opaque background, got ${end.background} (${context})`);
  const filenameLeft = await browser.executeSync(`
    const title = document.querySelector('#track-grid tbody td.cell[data-key="title"]').getBoundingClientRect();
    const filename = document.querySelector('#track-grid tbody td.cell[data-key="filename"]').getBoundingClientRect();
    const grid = document.querySelector("#grid-wrap").getBoundingClientRect();
    return {fromTitle: filename.left - title.right, past: filename.right - (grid.left + document.querySelector("#grid-wrap").clientWidth)};
  `);
  assert(filenameLeft.fromTitle >= -1 && filenameLeft.past <= 1, `Filename must sit right of the frozen Title: ${JSON.stringify(filenameLeft)} (${context})`);
  await scrollGrid(browser, 0);
}

async function checkArrowRightReveal(browser, layout) {
  await scrollGrid(browser, 0);
  await browser.click('#track-grid tbody tr[data-row="0"] td.cell[data-key="title"]');
  for (const key of layoutKeys[layout].slice(1)) {
    const reveal = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      const grid = document.querySelector("#grid-wrap");
      grid.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowRight" }));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const selected = [...document.querySelectorAll("td.cell.selected")];
        const title = document.querySelector('#track-grid tbody td.cell[data-key="title"]').getBoundingClientRect();
        const target = selected[0]?.getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();
        done({
          selected: selected.map(cell => cell.dataset.row + ":" + cell.dataset.key),
          clearOfTitle: target ? target.left - title.right : null,
          pastRight: target ? target.right - (gridRect.left + grid.clientWidth) : null,
        });
      }));
    `);
    assert.deepEqual(reveal.selected, [`0:${key}`], `ArrowRight must select ${key} in the ${layout} layout`);
    assert(reveal.clearOfTitle >= -1, `${key} must sit right of the frozen Title: ${JSON.stringify(reveal)} (${layout})`);
    assert(reveal.pastRight <= 1, `${key} must be fully inside the grid: ${JSON.stringify(reveal)} (${layout})`);
  }
  // Walking back left must reveal each column beside the stuck Title, not under it.
  for (const key of layoutKeys[layout].slice(0, -1).reverse()) {
    const back = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      const grid = document.querySelector("#grid-wrap");
      grid.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowLeft" }));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const selected = [...document.querySelectorAll("td.cell.selected")];
        const title = document.querySelector('#track-grid tbody td.cell[data-key="title"]').getBoundingClientRect();
        const target = selected[0]?.getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();
        done({
          selected: selected.map(cell => cell.dataset.row + ":" + cell.dataset.key),
          clearOfTitle: target ? target.left - title.right : null,
          titleLeft: title.left - gridRect.left,
        });
      }));
    `);
    assert.deepEqual(back.selected, [`0:${key}`], `ArrowLeft must select ${key} in the ${layout} layout`);
    if (key === "title") assert(back.titleLeft >= -1, `Title must stay visible after ArrowLeft: ${JSON.stringify(back)}`);
    else assert(back.clearOfTitle >= -1, `${key} must sit right of the frozen Title after ArrowLeft: ${JSON.stringify(back)} (${layout})`);
  }
}

export async function runFrozenTitle(browser) {
  await browser.waitForText("#track-count", "3 tracks");
  await invoke(browser, "set_e2e_zoom_window_size", { width: 760, height: 480 });
  await browser.waitForNativeWindowSize(760, 480);
  for (const layout of ["appleMusic", "spotify"]) {
    await chooseLayout(browser, layout);
    for (const theme of ["light", "dark"]) {
      await chooseTheme(browser, theme);
      await checkScrolledToFilename(browser, layout, theme);
    }
    await checkArrowRightReveal(browser, layout);
  }
}
