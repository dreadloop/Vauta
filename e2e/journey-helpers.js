import assert from "node:assert/strict";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

export async function edit(browser, row, key, value, commit = true) {
  const selector = `tr[data-row="${row}"] td[data-key="${key}"]`;
  await browser.click(selector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${selector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  if (commit) await browser.pressEnter();
}
export async function chooseLayout(browser, layout) {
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
export async function selectCells(browser, selectors) {
  await browser.click(selectors[0]);
  for (const selector of selectors.slice(1)) {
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
}
export async function emit(browser, event, payload) {
  const error = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit(arguments[0], arguments[1]).then(() => done(null), error => done(String(error)));
  `, [event, payload]);
  assert.equal(error, null);
}

export async function invoke(browser, command, args = {}) {
  const result = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke(arguments[0], arguments[1]).then(value => done({ value }), error => done({ error: String(error) }));
  `, [command, args]);
  assert.equal(result.error, undefined, result.error);
  return result.value;
}

let externalWriteSequence = 0;
export function changeExternalArtist(fixture, file, fill = "E") {
  // Overwrite the first stored artist; the FLAC fixture stores a second one.
  const artist = fixture.read(file).tags.TPE1.split("\0")[0];
  const bytes = readFileSync(file);
  const offset = bytes.indexOf(Buffer.from(artist));
  assert(offset >= 0);
  Buffer.from(fill.repeat(Buffer.byteLength(artist))).copy(bytes, offset);
  writeFileSync(file, bytes);
  const modified = new Date(Date.now() + 2000 + (++externalWriteSequence) * 1000);
  utimesSync(file, modified, modified);
  return bytes;
}

export async function assertSaveDialogLayout(browser, fixture, name) {
  if (process.platform !== "darwin") return;
  await invoke(browser, "set_e2e_zoom_window_size", {width: 960, height: 480});
  const directory = process.env.VAUTA_E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR) : path.join(fixture.directory, "save-dialog-qa");
  mkdirSync(directory, {recursive: true});
  for (const theme of ["light", "dark"]) {
    await browser.executeSync('const control = document.querySelector(`#dark-mode input[value="${arguments[0]}"]`); control.checked = true; control.dispatchEvent(new Event("change", {bubbles:true}));', [theme]);
    const error = await browser.executeAsync(`const done = arguments[arguments.length - 1]; window.__TAURI__.core.invoke("set_zoom", {percent: 150}).then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));`);
    assert.equal(error, null);
    const geometry = await browser.executeSync(`
      const rect = document.querySelector('#save-error-modal .modal-card').getBoundingClientRect();
      const list = document.querySelector('#save-error-list');
      return {left:rect.left, right:rect.right, top:rect.top, bottom:rect.bottom, width:innerWidth, height:innerHeight, listHeight:list.clientHeight, scrollWidth:list.scrollWidth, clientWidth:list.clientWidth};
    `);
    await browser.executeSync('document.querySelector("#save-error-modal .modal-card").scrollTop = 0');
    const data = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(directory, `${name}-${theme}.png`), Buffer.from(data, "base64"));
    await browser.executeSync('const card = document.querySelector("#save-error-modal .modal-card"); card.scrollTop = card.scrollHeight;');
    const actions = await browser.request("GET", browser.sessionPath("/screenshot"));
    writeFileSync(path.join(directory, `${name}-${theme}-actions.png`), Buffer.from(actions, "base64"));
    assert.equal(await browser.executeSync('const button = document.querySelector("#save-vauta-values-all"); const r = button.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === button'), true, "The bulk action must remain reachable by scrolling");
    assert(geometry.left >= 0 && geometry.right <= geometry.width && geometry.top >= 0 && geometry.bottom <= geometry.height && geometry.scrollWidth <= geometry.clientWidth + 1 && geometry.listHeight >= 60, `The error dialog and long messages must fit: ${JSON.stringify(geometry)}`);
  }
  await browser.executeAsync(`const done = arguments[arguments.length - 1]; window.__TAURI__.core.invoke("set_zoom", {percent: 100}).then(() => done(null), error => done(String(error)));`);
  await invoke(browser, "set_e2e_zoom_window_size", {width: 1240, height: 720});
}
