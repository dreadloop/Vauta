import assert from "node:assert/strict";

// The open menu, its field, and where focus is. Text edges come from a Range, so
// they measure the letters rather than the boxes around them.
const MENU_STATE = `
  const menu = document.querySelector(".select-menu:not(.hidden)");
  const base = { open: Boolean(menu), focused: document.activeElement.id || document.activeElement.textContent,
    settings: !document.querySelector("#settings-panel").classList.contains("hidden"),
    find: !document.querySelector("#find-bar").classList.contains("hidden"),
    selected: document.querySelectorAll("#track-grid td.selected").length };
  if (!menu) return base;
  const box = node => { const { left, right, top, bottom, width, height } = node.getBoundingClientRect(); return { left, right, top, bottom, width, height }; };
  const select = menu.parentElement.querySelector("select");
  const style = getComputedStyle(select);
  const option = menu.querySelector('[aria-selected="true"]');
  const range = document.createRange();
  range.selectNodeContents(option);
  return { ...base, menu: box(menu), field: box(select), option: box(option), textLeft: range.getBoundingClientRect().left,
    fieldTextLeft: select.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
    current: [...menu.querySelectorAll('[aria-selected="true"]')].map(node => node.textContent),
    scrolls: menu.scrollHeight > menu.clientHeight, contentHeight: menu.scrollHeight + 2, viewport: { width: innerWidth, height: innerHeight } };
`;
const menuState = browser => browser.executeSync(MENU_STATE);

async function pressKey(browser, key) {
  await browser.executeSync(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: arguments[0], bubbles: true, cancelable: true }));`, [key]);
}

async function press(browser, selector) {
  await browser.executeSync(`
    const target = document.querySelector(arguments[0]).getBoundingClientRect();
    const x = target.left + target.width / 2, y = target.top + target.height / 2;
    const send = (Type, name) => {
      const hit = document.elementFromPoint(x, y);
      hit.dispatchEvent(new Type(name, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
      return hit;
    };
    // Hit-test each event like a real press, so an open menu's backdrop takes it.
    send(PointerEvent, "pointerdown");
    const pressed = send(MouseEvent, "mousedown");
    send(PointerEvent, "pointerup");
    // A browser clicks an element only when the press and release both hit it.
    if (send(MouseEvent, "mouseup") === pressed) send(MouseEvent, "click");
  `, [selector]);
}

async function setZoom(browser, percent) {
  await browser.executeSync(`const zoom = document.querySelector("#zoom-level"); zoom.value = arguments[0]; zoom.dispatchEvent(new Event("change", { bubbles: true }));`, [String(percent)]);
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.zoomPercent;") === String(percent), 5_000, `Expected ${percent}% zoom`);
  await browser.executeAsync("const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));");
}

function assertAligned(state, label) {
  const detail = `${label}: ${JSON.stringify(state)}`;
  const close = (a, b) => Math.abs(a - b) <= 1;
  assert.equal(state.open, true, detail);
  assert(close(state.menu.left, state.field.left) && state.menu.width >= state.field.width - 1, `edges, ${detail}`);
  assert(close(state.textLeft, state.fieldTextLeft), `text, ${detail}`);
  assert(state.menu.top >= state.field.bottom || state.menu.bottom <= state.field.top, `covers its field, ${detail}`);
  assert(state.menu.left >= 0 && state.menu.right <= state.viewport.width && state.menu.top >= 0 && state.menu.bottom <= state.viewport.height, `leaves the window, ${detail}`);
  assert(state.option.top >= state.menu.top && state.option.bottom <= state.menu.bottom, `hides the current choice, ${detail}`);
  assert.equal(state.current.length, 1, detail);
}

async function openSettings(browser) {
  if ((await menuState(browser)).settings) return;
  await browser.click("#settings-action");
  await browser.waitUntil(async () => (await menuState(browser)).focused === "settings-panel", 5_000, "Expected Settings to take focus");
}

export async function runSelectMenus(browser) {
  await browser.waitForText("#track-count", "6 tracks");
  await browser.click("#find-action");

  // WebDriver sizes the window in physical pixels.
  const scale = await browser.executeAsync("const done = arguments[arguments.length - 1]; window.__TAURI__.window.getCurrentWindow().scaleFactor().then(done);");
  const zooms = [80, 90, 100, 110, 120, 130, 140, 150];
  const cases = [[1240, 720], [960, 480]].flatMap(([width, height]) => zooms.map(zoom => [width, height, zoom]));
  for (const [width, height, zoom] of cases) {
    await browser.setWindowRect(width * scale, height * scale);
    await browser.waitForNativeWindowSize(width, height);
    await setZoom(browser, zoom);
    for (const id of ["find-field", "zoom-level", "tag-layout"]) {
      if (id !== "find-field") await openSettings(browser);
      await press(browser, `#${id}`);
      const state = await menuState(browser);
      assertAligned(state, `${id} at ${width}x${height}, ${zoom}%`);
      // A 4px gap and a 6px margin, as in selectMenuPlacement.
      const fitsBelow = state.contentHeight + 10 <= state.viewport.height - state.field.bottom;
      if (height === 720 && zoom <= 100) assert.equal(fitsBelow, true, `${id} should have room below in a normal window`);
      if (fitsBelow) assert(state.menu.top >= state.field.bottom && !state.scrolls, `${id} opens below when there is room: ${JSON.stringify(state)}`);
      await pressKey(browser, "Escape");
      const closed = await menuState(browser);
      assert.deepEqual([closed.open, closed.focused, closed.find], [false, id, true], "Escape closes only the menu");
      if (id !== "find-field") assert.equal(closed.settings, true, "Escape leaves Settings open");
    }
    await pressKey(browser, "Escape");
    assert.equal((await menuState(browser)).settings, false, "a second Escape closes Settings");
  }

  await setZoom(browser, 100);
  // A press outside closes the menu without reaching the grid or closing Settings.
  await press(browser, "#find-field");
  await press(browser, '#track-grid tbody tr[data-row="4"] td.cell[data-key="title"]');
  let state = await menuState(browser);
  assert.deepEqual([state.open, state.focused, state.selected, state.find], [false, "find-field", 0, true]);
  await openSettings(browser);
  await press(browser, "#tag-layout");
  await press(browser, "#find-query");
  state = await menuState(browser);
  assert.deepEqual([state.open, state.focused, state.settings], [false, "tag-layout", true]);

  // Keyboard: the choice reaches the app, and the menu then marks it.
  await pressKey(browser, " ");
  await pressKey(browser, "a");
  assert.equal((await menuState(browser)).focused, "Apple Music");
  await pressKey(browser, "Enter");
  assert.deepEqual(await browser.executeSync(`return [document.activeElement.id, document.querySelector("#tag-layout").value, localStorage.getItem("vauta-tag-layout")];`),
    ["tag-layout", "appleMusic", "appleMusic"]);
  await pressKey(browser, "ArrowDown");
  assert.deepEqual((await menuState(browser)).current, ["Apple Music"]);
  await pressKey(browser, "Escape");

  // Zoom can change by shortcut while its own menu is open.
  await press(browser, "#zoom-level");
  await setZoom(browser, 110);
  state = await menuState(browser);
  assert.deepEqual([state.open, state.focused, state.settings], [false, "zoom-level", true]);
  await press(browser, "#zoom-level");
  assert.deepEqual((await menuState(browser)).current, ["110%"]);
  await press(browser, ".select-menu:not(.hidden) .select-menu-option:nth-child(3)");
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.zoomPercent;") === "100", 5_000, "Expected the menu to set 100% zoom");
}
