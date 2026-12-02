import assert from "node:assert/strict";

import { chooseLayout, invoke } from "./journey-helpers.js";

const layoutKeys = {
  appleMusic: ["coverPath", "title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"],
  spotify: ["coverPath", "title", "artist", "album", "filename"],
};
const columnOf = { title: "title", filename: "filename" };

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

function isOpaque(color) {
  return /^rgb\(/.test(color) || /^rgba\(.*,\s*1\)$/.test(color) || /\/\s*1\)$/.test(color);
}

// A synthetic contextmenu event: safaridriver cannot send a right-click, and the
// handler under test reads only the target and the pointer position.
async function rightClickHeader(browser, column) {
  await browser.executeSync(`
    const header = document.querySelector('#track-grid th[data-column="' + arguments[0] + '"]');
    const rect = header.getBoundingClientRect();
    header.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 10 }));
  `, [column]);
}

async function pressOnHeaderButton(browser, column, init) {
  return await browser.executeSync(`
    const button = document.querySelector('#track-grid th[data-column="' + arguments[0] + '"] .column-sort');
    button.focus();
    return button.dispatchEvent(new KeyboardEvent("keydown", Object.assign({ bubbles: true, cancelable: true }, arguments[1]))) === false;
  `, [column, init]);
}

function menuState(browser) {
  return browser.executeSync(`
    const menu = document.querySelector("#column-context-menu");
    const item = menu.querySelector('[role="menuitem"]');
    const column = document.activeElement?.closest?.("th[data-column]")?.dataset.column ?? null;
    return {
      open: !menu.classList.contains("hidden"),
      label: item.textContent.trim(),
      itemFocused: document.activeElement === item,
      focusedHeader: column,
      itemCount: menu.querySelectorAll('[role="menuitem"]').length,
    };
  `);
}

async function waitForMenu(browser, context) {
  await browser.waitUntil(async () => (await menuState(browser)).itemFocused, 2_000, `Expected the focused menu item (${context})`);
  return menuState(browser);
}

function pinState(browser) {
  return browser.executeSync(`
    const table = document.querySelector("#track-grid");
    const header = column => document.querySelector('#track-grid th[data-column="' + column + '"]');
    const glyph = column => {
      const element = header(column).querySelector(".pin-indicator");
      return { display: getComputedStyle(element).display, width: element.getBoundingClientRect().width };
    };
    const label = column => {
      const element = header(column).querySelector(".pin-label");
      return { display: getComputedStyle(element).display, text: element.textContent };
    };
    return {
      classes: ["pin-title", "pin-filename", "pin-covering"].filter(name => table.classList.contains(name)),
      stored: localStorage.getItem("vauta-pinned-column"),
      pinnedHeaders: ["title", "filename"].filter(column => header(column).hasAttribute("data-pinned")),
      glyph: { title: glyph("title"), filename: glyph("filename") },
      label: { title: label("title"), filename: label("filename") },
      artistHasGlyph: header("artist") ? Boolean(header("artist").querySelector(".pin-indicator")) : false,
    };
  `);
}

// What the user sees at a pinned column's edge: the topmost element over its
// cell and over its header.
function edgeSnapshot(browser, column) {
  return browser.executeSync(`
    const grid = document.querySelector("#grid-wrap");
    const gridRect = grid.getBoundingClientRect();
    const gridRight = gridRect.left + grid.clientWidth;
    const header = document.querySelector('#track-grid th[data-column="' + arguments[0] + '"]');
    const cell = document.querySelector('#track-grid tbody td.cell[data-key="' + arguments[0] + '"]');
    const headerRect = header.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    const x = arguments[0] === "title" ? gridRect.left + Math.min(headerRect.width, cellRect.width) / 2 : gridRight - Math.min(headerRect.width, cellRect.width) / 2;
    const rowHit = document.elementFromPoint(x, cellRect.top + cellRect.height / 2);
    const headerHit = document.elementFromPoint(x, headerRect.top + headerRect.height / 2);
    return {
      scrollLeft: grid.scrollLeft,
      scrollable: grid.scrollWidth > grid.clientWidth,
      maxScroll: grid.scrollWidth - grid.clientWidth,
      headerLeft: headerRect.left - gridRect.left,
      headerRight: headerRect.right - gridRight,
      cellLeft: cellRect.left - gridRect.left,
      cellRight: cellRect.right - gridRight,
      rowHitKey: rowHit?.closest("td")?.dataset.key ?? null,
      headerHitColumn: headerHit?.closest("th")?.dataset.column ?? null,
      background: getComputedStyle(cell).backgroundColor,
    };
  `, [column]);
}

// Header parts relative to the header, so pinned and unpinned layouts compare
// even while the header is stuck at an edge.
function headerParts(browser, column) {
  return browser.executeSync(`
    const header = document.querySelector('#track-grid th[data-column="' + arguments[0] + '"]');
    const base = header.getBoundingClientRect();
    const box = selector => {
      const rect = header.querySelector(selector).getBoundingClientRect();
      return { left: rect.left - base.left, right: rect.right - base.left, width: rect.width };
    };
    return { width: base.width, label: box(".column-sort-label"), chevron: box(".sort-indicator"), glyph: box(".pin-indicator") };
  `, [column]);
}

function assertGlyphLeavesRowInPlace(unpinned, pinned, context) {
  assert(Math.abs(pinned.label.left - unpinned.label.left) <= 0.5, `Pinning must not move the label: ${JSON.stringify({ unpinned, pinned })} (${context})`);
  assert(Math.abs(pinned.chevron.left - unpinned.chevron.left) <= 0.5, `Pinning must not move the sort chevron: ${JSON.stringify({ unpinned, pinned })} (${context})`);
  assert(pinned.glyph.width > 0 && pinned.glyph.right <= pinned.width, `The pin glyph stays inside its header (${context})`);
  assert(pinned.glyph.left >= pinned.chevron.right + 4, `The pin glyph must not crowd the sort chevron: ${JSON.stringify(pinned)} (${context})`);
}

async function settle(browser) {
  await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    requestAnimationFrame(() => requestAnimationFrame(() => done(null)));
  `);
}

async function pinFromMenu(browser, column, expectedLabel, context) {
  await rightClickHeader(browser, column);
  const menu = await waitForMenu(browser, context);
  assert.equal(menu.open, true, context);
  assert.equal(menu.itemCount, 1, `The column menu has one item (${context})`);
  assert.equal(menu.label, expectedLabel, context);
  await browser.click('#column-context-menu [role="menuitem"]');
  await settle(browser);
  assert.equal((await menuState(browser)).open, false, `Choosing the item closes the menu (${context})`);
}

// ArrowLeft once, then ArrowRight to the last column and ArrowLeft back, checking
// after each move that the target is fully visible beside the pinned column.
async function checkArrowWalk(browser, layout, pinned, context) {
  await scrollGrid(browser, 0);
  await browser.click('#track-grid tbody tr[data-row="0"] td.cell[data-key="title"]');
  const keys = layoutKeys[layout];
  const moves = ["ArrowLeft", ...keys.slice(1).map(() => "ArrowRight"), ...keys.slice(1).map(() => "ArrowLeft")];
  const visited = [];
  for (const move of moves) {
    const result = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      const grid = document.querySelector("#grid-wrap");
      grid.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: arguments[0] }));
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const selected = [...document.querySelectorAll("td.cell.selected")];
        const target = selected[0]?.getBoundingClientRect();
        const gridRect = grid.getBoundingClientRect();
        const pinnedCell = arguments[1] ? document.querySelector('#track-grid tbody tr[data-row="0"] td.cell[data-key="' + arguments[1] + '"]').getBoundingClientRect() : null;
        done({
          selected: selected.map(cell => cell.dataset.row + ":" + cell.dataset.key),
          left: target ? target.left - gridRect.left : null,
          right: target ? target.right - (gridRect.left + grid.clientWidth) : null,
          pinnedLeft: pinnedCell ? pinnedCell.left - gridRect.left : null,
          pinnedRight: pinnedCell ? pinnedCell.right - gridRect.left : null,
          targetRight: target ? target.right - gridRect.left : null,
        });
      }));
    `, [move, pinned]);
    const key = result.selected[0]?.split(":")[1];
    visited.push(key);
    const detail = `${JSON.stringify(result)} (${context}, after ${move})`;
    assert.equal(result.selected.length, 1, `One cell must be selected ${detail}`);
    assert(result.left >= -1 && result.right <= 1, `${key} must be fully inside the grid ${detail}`);
    if (!pinned || key === pinned) continue;
    const order = keys.indexOf(key) - keys.indexOf(pinned);
    if (pinned === "title" && order > 0) assert(result.left >= result.pinnedRight - 1, `${key} must sit right of the pinned Title ${detail}`);
    if (pinned === "title" && order < 0) assert(result.targetRight <= result.pinnedLeft + 1, `${key} must sit left of Title ${detail}`);
    if (pinned === "filename") assert(result.targetRight <= result.pinnedLeft + 1, `${key} must sit left of the pinned Filename ${detail}`);
  }
  assert.deepEqual(visited, ["coverPath", ...keys.slice(1), ...keys.slice(0, -1).reverse()], `The walk must visit every column in order (${context})`);
}

async function checkDefault(browser, layout, context) {
  await scrollGrid(browser, "end");
  const state = await pinState(browser);
  assert.deepEqual(state.classes, [], `Nothing is pinned by default (${context})`);
  assert.equal(state.stored, null, context);
  assert.deepEqual(state.pinnedHeaders, [], context);
  assert.equal(state.glyph.title.display, "none", `No pin glyph by default (${context})`);
  assert.equal(state.glyph.filename.display, "none", context);
  assert.equal(state.label.title.display, "none", `No pinned label by default (${context})`);
  const end = await edgeSnapshot(browser, "title");
  assert.equal(end.scrollable, true, `The grid must scroll sideways in the ${context}`);
  assert(end.scrollLeft > 0, `Expected the grid to scroll in the ${context}`);
  await scrollGrid(browser, 0);
  const start = await edgeSnapshot(browser, "title");
  // Nothing is sticky by default: Title moves exactly as far as the grid scrolled.
  assert(Math.abs((start.headerLeft - end.headerLeft) - end.scrollLeft) <= 1 && Math.abs((start.cellLeft - end.cellLeft) - end.scrollLeft) <= 1, `Title must scroll with the grid by default: ${JSON.stringify({ start, end })} (${context})`);
  const filename = await edgeSnapshot(browser, "filename");
  assert(filename.headerRight > 0, `Filename starts beyond the right edge by default: ${JSON.stringify(filename)} (${context})`);
}

async function checkPinnedTitle(browser, layout, context) {
  const state = await pinState(browser);
  assert.deepEqual(state.pinnedHeaders, ["title"], context);
  assert.equal(state.stored, "title", context);
  assert(state.classes.includes("pin-title") && !state.classes.includes("pin-filename"), `Only Title is pinned (${context})`);
  assert.notEqual(state.glyph.title.display, "none", `Title shows the pin glyph (${context})`);
  assert(state.glyph.title.width > 0, context);
  assert.equal(state.glyph.filename.display, "none", `Filename shows no glyph (${context})`);
  assert.equal(state.label.title.text, ", pinned", `The pinned label follows the title for assistive technology (${context})`);
  assert.equal(state.label.filename.display, "none", context);

  await scrollGrid(browser, 0);
  const start = await edgeSnapshot(browser, "title");
  assert(start.cellLeft > 0, `Title starts after the row number and Art (${context})`);
  assert.equal((await pinState(browser)).classes.includes("pin-covering"), false, `The divider stays normal until Title covers other columns (${context})`);

  await scrollGrid(browser, "end");
  const end = await edgeSnapshot(browser, "title");
  assert(end.scrollLeft > 0, `Expected the grid to scroll in the ${context}`);
  // A narrow layout may scroll less than Title's offset, so Title never reaches the edge.
  const expectedLeft = Math.max(0, start.cellLeft - end.scrollLeft);
  assert(Math.abs(end.headerLeft - expectedLeft) <= 1 && Math.abs(end.cellLeft - expectedLeft) <= 1, `Title must stick at the grid's left edge: ${JSON.stringify(end)} (${context})`);
  assert.equal(end.rowHitKey, "title", `A Title cell must be the topmost element at Title's position: ${JSON.stringify(end)} (${context})`);
  assert.equal(end.headerHitColumn, "title", `The Title header must stay above the other headers (${context})`);
  assert(isOpaque(end.background), `Title cells must have an opaque background, got ${end.background} (${context})`);
  assert.equal((await pinState(browser)).classes.includes("pin-covering"), end.scrollLeft > start.cellLeft, `The divider strengthens only while Title covers other columns (${context})`);

  await browser.click('#track-grid tbody tr[data-row="0"] td.cell[data-key="title"]');
  const selected = await browser.executeSync(`return getComputedStyle(document.querySelector('#track-grid tbody td.cell.selected[data-key="title"]')).backgroundColor;`);
  assert(isOpaque(selected), `A selected pinned Title cell must be opaque, got ${selected} (${context})`);

  await checkArrowWalk(browser, layout, "title", `Title pinned, ${context}`);
}

async function checkPinnedFilename(browser, layout, context) {
  const state = await pinState(browser);
  assert.deepEqual(state.pinnedHeaders, ["filename"], `Pinning Filename unpins Title (${context})`);
  assert.equal(state.stored, "filename", context);
  assert(state.classes.includes("pin-filename") && !state.classes.includes("pin-title"), `Only Filename is pinned (${context})`);
  assert.equal(state.glyph.title.display, "none", `The glyph left Title (${context})`);
  assert.notEqual(state.glyph.filename.display, "none", `Filename shows the pin glyph (${context})`);
  assert(state.glyph.filename.width > 0, context);
  assert.equal(state.label.filename.text, ", pinned", context);
  // Fractional widths, because WebKit on macOS 26 rounds a zoomed element's
  // scrollWidth and clientWidth differently, so they can disagree on a label that fits.
  const label = await browser.executeSync(`
    const label = document.querySelector('#track-grid th[data-column="filename"] .column-sort-label');
    const text = document.createRange();
    text.selectNodeContents(label);
    return { box: label.getBoundingClientRect().width, text: text.getBoundingClientRect().width };
  `);
  assert(label.text > 0 && label.text <= label.box + 0.1, `The pin glyph must not truncate the Filename label: ${JSON.stringify(label)} (${context})`);

  await scrollGrid(browser, 0);
  const start = await edgeSnapshot(browser, "filename");
  assert(Math.abs(start.headerRight) <= 1 && Math.abs(start.cellRight) <= 1, `Filename must stick at the grid's right edge while scrolled to the start: ${JSON.stringify(start)} (${context})`);
  assert.equal(start.rowHitKey, "filename", `A Filename cell must be the topmost element at Filename's position: ${JSON.stringify(start)} (${context})`);
  assert.equal(start.headerHitColumn, "filename", `The Filename header must stay above the other headers (${context})`);
  assert(isOpaque(start.background), `Filename cells must have an opaque background, got ${start.background} (${context})`);
  assert.equal((await pinState(browser)).classes.includes("pin-covering"), true, `The divider strengthens while Filename covers other columns (${context})`);

  await scrollGrid(browser, "end");
  assert.equal((await pinState(browser)).classes.includes("pin-covering"), false, `The divider is normal once the grid is scrolled to its end (${context})`);
  const end = await edgeSnapshot(browser, "filename");
  assert(Math.abs(end.headerRight) <= 1, `Filename ends at the grid's right edge (${context})`);

  await scrollGrid(browser, 0);
  await browser.click('#track-grid tbody tr[data-row="0"] td.cell[data-key="filename"]');
  const selected = await browser.executeSync(`return getComputedStyle(document.querySelector('#track-grid tbody td.cell.selected[data-key="filename"]')).backgroundColor;`);
  assert(isOpaque(selected), `A selected pinned Filename cell must be opaque, got ${selected} (${context})`);

  await checkArrowWalk(browser, layout, "filename", `Filename pinned, ${context}`);
}

async function checkKeyboardMenu(browser, context) {
  // ContextMenu opens the menu under the focused header, and Escape returns focus to it.
  assert.equal(await pressOnHeaderButton(browser, "title", { key: "ContextMenu" }), true, `ContextMenu on the Title header button must be handled (${context})`);
  const opened = await waitForMenu(browser, context);
  assert.equal(opened.label, "Pin column", context);
  await browser.executeSync(`document.querySelector("#column-context-menu").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));`);
  const closed = await menuState(browser);
  assert.equal(closed.open, false, `Escape closes the column menu (${context})`);
  assert.equal(closed.focusedHeader, "title", `Escape returns focus to the Title header button (${context})`);

  // Shift+F10 on the pinned Filename header offers Unpin.
  assert.equal(await pressOnHeaderButton(browser, "filename", { key: "F10", shiftKey: true }), true, `Shift+F10 on the Filename header button must be handled (${context})`);
  const unpin = await waitForMenu(browser, context);
  assert.equal(unpin.label, "Unpin column", context);
  await browser.click('#column-context-menu [role="menuitem"]');
  await settle(browser);
  const state = await pinState(browser);
  assert.deepEqual(state.classes, [], `Unpin restores the default (${context})`);
  assert.equal(state.stored, null, context);
  assert.deepEqual(state.pinnedHeaders, [], context);
  assert.equal(state.glyph.filename.display, "none", context);
}

async function checkOtherHeadersUnchanged(browser, context) {
  await rightClickHeader(browser, "artist");
  assert.equal((await menuState(browser)).open, false, `Right-clicking another header must not open the column menu (${context})`);
  // With a cell selected, the grid's own handler may open the cell menu; only the column menu matters here.
  await pressOnHeaderButton(browser, "artist", { key: "ContextMenu" });
  assert.equal((await menuState(browser)).open, false, `ContextMenu on another header must not open the column menu (${context})`);
  await browser.executeSync(`
    const cellMenu = document.querySelector("#cell-context-menu");
    if (!cellMenu.classList.contains("hidden")) cellMenu.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
  `);
}

async function runLayout(browser, layout, theme) {
  const context = `${layout} layout, ${theme} theme`;
  await chooseLayout(browser, layout);
  await chooseTheme(browser, theme);
  await checkDefault(browser, layout, context);
  await checkOtherHeadersUnchanged(browser, context);

  const unpinnedTitle = await headerParts(browser, "title");
  const unpinnedFilename = await headerParts(browser, "filename");
  await pinFromMenu(browser, "title", "Pin column", context);
  assertGlyphLeavesRowInPlace(unpinnedTitle, await headerParts(browser, "title"), `Title, ${context}`);
  await checkPinnedTitle(browser, layout, context);

  await pinFromMenu(browser, "filename", "Pin column", context);
  assertGlyphLeavesRowInPlace(unpinnedFilename, await headerParts(browser, "filename"), `Filename, ${context}`);
  await checkPinnedFilename(browser, layout, context);

  await checkKeyboardMenu(browser, context);
  await checkDefault(browser, layout, `${context}, after unpinning`);

  // Unpinning Title through its own menu item.
  await pinFromMenu(browser, "title", "Pin column", context);
  await pinFromMenu(browser, "title", "Unpin column", context);
  assert.deepEqual((await pinState(browser)).classes, [], `Unpin restores the default (${context})`);
}

export async function runColumnPinning(browser) {
  await browser.waitForText("#track-count", "3 tracks");
  await invoke(browser, "set_e2e_zoom_window_size", { width: 960, height: 480 });
  await browser.waitForNativeWindowSize(960, 480);
  // At the minimum width the Spotify layout fits without scrolling, so 130% zoom
  // supplies the narrow viewport in which every layout scrolls sideways.
  await invoke(browser, "set_zoom", { percent: 130 });
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.zoomPercent;") === "130", 5000, "Expected 130% zoom");
  await runLayout(browser, "appleMusic", "light");
  await runLayout(browser, "appleMusic", "dark");
  await runLayout(browser, "spotify", "light");
}
