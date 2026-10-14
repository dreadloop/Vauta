import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const invoke = (browser, command, args = {}) => browser.executeAsync(`
  const done = arguments[arguments.length - 1];
  window.__TAURI__.core.invoke(arguments[0], arguments[1]).then(done, error => done({error: String(error)}));
`, [command, args]).then(result => { if (result?.error) throw new Error(result.error); return result; });

async function capture(browser, name) {
  if (!process.env.VAUTA_E2E_SCREENSHOT_DIR) return;
  const directory = path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR);
  mkdirSync(directory, { recursive: true });
  const data = await browser.request("GET", browser.sessionPath("/screenshot"));
  writeFileSync(path.join(directory, `${name}.png`), Buffer.from(data, "base64"));
  if (process.platform === "darwin" && process.env.VAUTA_E2E_NATIVE_SCREENSHOTS === "1") {
    const {windowNumber} = await invoke(browser, "get_e2e_window_controls");
    execFileSync("/usr/sbin/screencapture", ["-x", "-o", "-l", String(windowNumber), path.join(directory, `${name}-native.png`)]);
  }
}

async function layout(browser) {
  const view = await browser.executeSync(`
    const toolbar = document.querySelector("#app-toolbar").getBoundingClientRect();
    const open = document.querySelector("#open-directory").getBoundingClientRect();
    const groups = [".toolbar-leading", ".toolbar-center", ".toolbar-actions"].map(selector => document.querySelector(selector).getBoundingClientRect());
    const buttons = [...document.querySelectorAll("#app-toolbar button")].filter(button => button.offsetParent && !button.closest("menu"));
    return {fullscreen: document.documentElement.dataset.fullscreen, zoom: Number(document.documentElement.dataset.zoomPercent),
      height: toolbar.height, openLeft: open.left, padding: parseFloat(getComputedStyle(document.querySelector("#app-toolbar")).getPropertyValue("--toolbar-padding")),
      fits: buttons.every(button => { const r = button.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1; }),
      separate: groups[0].right <= groups[1].left + 0.1 && groups[1].right <= groups[2].left + 0.1};
  `);
  const native = await invoke(browser, "get_e2e_window_controls");
  return { ...view, controls: native.buttons, nativeVisible: native.visible };
}

async function waitWindowedLayout(browser, percent) {
  let snapshot;
  await browser.waitUntil(async () => {
    snapshot = await layout(browser);
    return snapshot.fullscreen === "false" && snapshot.zoom === percent
      && snapshot.controls.every(([, top, , height]) => Math.abs(top + height / 2 - 24 * percent / 100) < 0.6);
  }, 5000, `Native controls did not align at ${percent}%`);
  assert(snapshot.fits && snapshot.separate, JSON.stringify(snapshot));
  assert(snapshot.nativeVisible, "Native traffic lights must remain visible outside fullscreen");
  assert(Math.abs(snapshot.height - 48) < 0.1);
  const right = Math.max(...snapshot.controls.map(([left, , width]) => left + width));
  assert(snapshot.openLeft * percent / 100 >= right + 8, JSON.stringify(snapshot));
  assert(Math.abs(snapshot.controls[0][0] - 12) < 0.1);
  return snapshot;
}

async function doubleClickRegion(browser, selector) {
  await browser.executeSync(`
    const selector = arguments[0];
    const target = document.querySelector(selector);
    for (const type of ["mousedown", "mouseup"]) target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, button: 0, buttons: type === "mousedown" ? 1 : 0, detail: 2, clientX: 300, clientY: 20,
    }));
  `, [selector]);
}

async function checkDragRegion(browser, selector) {
  for (const expected of [true, false]) {
    await doubleClickRegion(browser, selector);
    await browser.waitUntil(() => browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      window.__TAURI__.window.getCurrentWindow().isMaximized().then(done);
    `).then(value => value === expected), 5000, `Expected maximization to become ${expected}`);
    assert((await invoke(browser, "get_e2e_window_controls")).visible,
      "Native controls disappeared after double-click maximization");
  }
}

export async function runRecoveryChrome(browser) {
  if (process.platform !== "darwin") return;
  await checkDragRegion(browser, "#window-drag-region");
  await invoke(browser, "set_e2e_zoom_window_size", {width: 760, height: 480});
  await browser.waitForNativeWindowSize(760, 480);
  await invoke(browser, "set_zoom", {percent: 150});
  await browser.waitUntil(async () => {
    const native = await invoke(browser, "get_e2e_window_controls");
    const view = await browser.executeSync(`
      const strip = document.querySelector("#window-drag-region").getBoundingClientRect();
      const card = document.querySelector(".startup-recovery-card").getBoundingClientRect();
      const recovery = document.querySelector("#startup-recovery").getBoundingClientRect();
      return {zoom: document.documentElement.dataset.zoomPercent, stripTop: strip.top, stripHeight: strip.height,
        cardTop: card.top, recoveryTop: recovery.top,
        toolbarHidden: document.querySelector("#app-toolbar").getBoundingClientRect().height === 0};
    `);
    return view.zoom === "150" && view.stripTop === 0 && view.stripHeight === 48 && view.cardTop >= 48 && view.recoveryTop === 48
      && view.toolbarHidden && native.visible && native.buttons.every(([, top, , height]) => Math.abs(top + height / 2 - 36) < 0.6);
  }, 5000, "Recovery content overlapped its native controls or drag region");
  await capture(browser, "chrome-recovery-minimum-150");
  await browser.executeSync('document.querySelector("#quit-startup-recovery").scrollIntoView({block: "nearest"});');
  assert(await browser.executeSync(`
    const quit = document.querySelector("#quit-startup-recovery").getBoundingClientRect();
    return quit.top >= 48 && quit.bottom <= innerHeight
      && document.elementFromPoint(innerWidth / 2, 24).id === "window-drag-region";
  `), "Recovery actions must scroll into view below the native controls");
  await capture(browser, "chrome-recovery-scrolled-150");
  await invoke(browser, "set_zoom", {percent: 100});
  await invoke(browser, "set_e2e_zoom_window_size", {width: 1240, height: 720});
  await browser.waitForNativeWindowSize(1240, 720);
}

export async function runWindowChrome(browser) {
  if (process.platform !== "darwin") return;
  await browser.waitForText("#track-count", "1 track");
  await checkDragRegion(browser, "#selection-count");
  await doubleClickRegion(browser, "#open-directory");
  assert.equal(await browser.executeAsync(`const done = arguments[arguments.length - 1];
    window.__TAURI__.window.getCurrentWindow().isMaximized().then(done);`), false,
    "Command buttons must not maximize the window");
  for (const width of [1240, 760]) {
    await invoke(browser, "set_e2e_zoom_window_size", {width, height: 720});
    await browser.waitForNativeWindowSize(width, 720);
    for (const percent of [80, 100, 150]) {
      await invoke(browser, "set_zoom", {percent});
      await waitWindowedLayout(browser, percent);
      // AppKit resets the controls whenever the unsaved-changes marker changes.
      for (const edited of [true, false]) {
        await invoke(browser, "set_document_edited", {edited});
        await waitWindowedLayout(browser, percent);
      }
      for (const dark of [false, true]) {
        await browser.executeSync("document.documentElement.classList.toggle('dark', arguments[0]);", [dark]);
        await browser.executeAsync("const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));");
        await capture(browser, `chrome-${width}-${percent}-${dark ? "dark" : "light"}`);
      }
    }
  }
  for (const percent of [100, 150]) {
    await invoke(browser, "set_zoom", {percent});
    await waitWindowedLayout(browser, percent);
    await invoke(browser, "set_e2e_fullscreen", {fullscreen: true});
    await browser.waitUntil(async () => {
      const snapshot = await layout(browser);
      return snapshot.fullscreen === "true" && Math.abs(snapshot.openLeft - snapshot.padding) < 0.1;
    }, 10000, "Open did not return to the left edge in fullscreen");
    await capture(browser, `chrome-fullscreen-${percent}`);
    await invoke(browser, "set_e2e_fullscreen", {fullscreen: false});
    await waitWindowedLayout(browser, percent);
    await capture(browser, `chrome-restored-${percent}`);
  }
}
