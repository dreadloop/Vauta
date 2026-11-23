import assert from "node:assert/strict";
import {mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import { assertToolbarFits, TOOLBAR_FIT_REPORT } from "./toolbar.e2e.js";

async function invoke(browser, command, args = {}) {
  const result = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke(arguments[0], arguments[1])
      .then(value => done({value}), error => done({error: String(error)}));
  `, [command, args]);
  assert.equal(result.error, undefined);
  return result.value;
}
async function waitZoom(browser, percent) {
  await browser.waitUntil(async () => await browser.executeSync("return document.documentElement.dataset.zoomPercent;") === String(percent), 5000, `Expected ${percent}% zoom`);
  await browser.executeAsync("const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(done));");
  const actual = await browser.executeAsync(`const done = arguments[arguments.length - 1]; const windowHandle = window.__TAURI__.window.getCurrentWindow(); Promise.all([windowHandle.innerSize(), windowHandle.scaleFactor()]).then(([size, scale]) => done(size.width / scale / innerWidth));`);
  assert(Math.abs(actual - percent / 100) < 0.005, `Expected actual WebView zoom ${percent}%, got ${actual * 100}%`);
}
async function chooseZoom(browser, percent) {
  await browser.executeSync(`const control = document.querySelector("#zoom-level"); control.value = String(arguments[0]); control.dispatchEvent(new Event("change", {bubbles:true}));`, [percent]);
  await waitZoom(browser, percent);
}
async function zoomKey(browser, key) {
  const mac = await browser.executeSync('return navigator.platform.startsWith("Mac");');
  if (mac && (await invoke(browser, "get_zoom")).nativeShortcuts) {
    const handled = await invoke(browser, "dispatch_e2e_menu_key", {key});
    if (key !== "+") { assert.equal(handled, true, `AppKit must handle Cmd+${key}`); return; }
    if (handled) return;
  }
  await browser.executeSync(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:arguments[0], bubbles:true, cancelable:true, ctrlKey:!arguments[1], metaKey:arguments[1], shiftKey:arguments[0] === "+"}));`, [key, mac]);
}
async function waitSettingsOpen(browser, open) {
  await browser.waitUntil(async () => await browser.executeSync('return !document.querySelector("#settings-panel").classList.contains("hidden");') === open, 5000, `Expected Settings ${open ? "open" : "closed"}`);
}
async function openFormatter(browser, mainHandle) {
  await invoke(browser, "open_filename_formatter");
  let handle;
  await browser.waitUntil(async () => {handle = (await browser.windowHandles()).find(item => item !== mainHandle); return !!handle;}, 5000, "Expected formatter window");
  await browser.switchToWindow(handle);
  await browser.activateWindow();
  await browser.waitForElement("#filename-scheme");
  assert.equal(await browser.executeSync('return document.querySelector("#warning-modal").classList.contains("hidden");'), true);
  return handle;
}
async function nativeSize(browser) {
  return browser.executeAsync(`const done = arguments[arguments.length - 1]; window.__TAURI__.window.getCurrentWindow().innerSize().then(size => done([size.width, size.height]));`);
}
async function screenshot(browser, directory, name) {
  mkdirSync(directory, {recursive: true});
  const data = await browser.request("GET", browser.sessionPath("/screenshot"));
  writeFileSync(path.join(directory, `${name}.png`), Buffer.from(data, "base64"));
}

export async function runZoom(browser, fixture, context) {
  const {appDataDirectory, restart} = context;
  await browser.waitForText("#track-count", "6 tracks");
  await waitZoom(browser, 100);
  const macMenus = await browser.executeSync('return navigator.platform.startsWith("Mac");');
  if (macMenus) {
    assert.equal(await invoke(browser, "dispatch_e2e_menu_key", {key: ","}), true, "AppKit must handle Cmd+,");
    await waitSettingsOpen(browser, true);
    // The panel takes focus on the animation frame after it opens.
    await browser.waitUntil(async () => await browser.executeSync('return document.activeElement.id;') === "settings-panel", 3000, "Cmd+, must focus the Settings panel");
    assert.equal(await invoke(browser, "dispatch_e2e_menu_key", {key: ","}), true);
    await waitSettingsOpen(browser, false);
    assert.equal(await browser.executeSync('return document.activeElement.id;'), "settings-action");
  }
  assert.deepEqual(await browser.executeSync('return [...document.querySelector("#zoom-level").options].map(option => Number(option.value));'), [80,90,100,110,120,130,140,150]);
  const native = await nativeSize(browser);
  await browser.click("#settings-action");
  await chooseZoom(browser, 120);
  assert.deepEqual(await nativeSize(browser), native);
  assert.equal(JSON.parse(readFileSync(path.join(appDataDirectory, "zoom-preference.json"))), 120);
  await browser.click("#settings-action");
  const cell = 'tbody tr[data-row="0"] td[data-key="title"]';
  await browser.executeSync(`const cell = document.querySelector(arguments[0]); cell.dispatchEvent(new MouseEvent("dblclick", {bubbles:true})); const input = cell.querySelector("input"); input.value = "Pending zoom edit"; input.focus(); input.setSelectionRange(2, 7); window.__zoomInput = input;`, [cell]);
  await zoomKey(browser, "="); await waitZoom(browser, 130);
  assert.deepEqual(await browser.executeSync('return [document.activeElement === window.__zoomInput, window.__zoomInput.isConnected, window.__zoomInput.value, window.__zoomInput.selectionStart, window.__zoomInput.selectionEnd];'), [true,true,"Pending zoom edit",2,7]);
  const revision = (await invoke(browser, "get_zoom")).revision;
  await zoomKey(browser, "+"); await waitZoom(browser, 140);
  assert.equal((await invoke(browser, "get_zoom")).revision, revision + 1, "One shortcut must produce one step");
  await zoomKey(browser, "-"); await waitZoom(browser, 130);
  await zoomKey(browser, "0"); await waitZoom(browser, 100);
  await browser.pressEscape();
  assert.equal(await browser.text("#dirty-count"), "0 unsaved tracks");
  await browser.click(cell);
  const selectedBefore = await browser.executeSync('return [...document.querySelectorAll("td.cell.selected")].map(cell => [cell.parentElement.dataset.trackId,cell.dataset.key]);');
  assert.equal(selectedBefore.length,1);
  const snapshots = await browser.executeAsync(`const done = arguments[arguments.length - 1]; Promise.all(Array.from({length: 5}, () => window.__TAURI__.core.invoke("step_zoom", {direction: 1}))).then(done);`);
  assert.deepEqual(snapshots.map(item => item.percent).sort((a,b) => a-b), [110,120,130,140,150]);
  await waitZoom(browser, 150);
  assert.deepEqual(await browser.executeSync('return [...document.querySelectorAll("td.cell.selected")].map(cell => [cell.parentElement.dataset.trackId,cell.dataset.key]);'),selectedBefore);
  const mac = await browser.executeSync('return navigator.platform.startsWith("Mac");');
  if (mac) assert.deepEqual(await invoke(browser, "get_e2e_zoom_menu"), [["Zoom In",false],["Zoom Out",true],["Actual Size",true]]);
  await invoke(browser, "set_zoom", {percent: 80}); await waitZoom(browser, 80);
  if (mac) assert.deepEqual(await invoke(browser, "get_e2e_zoom_menu"), [["Zoom In",true],["Zoom Out",false],["Actual Size",true]]);
  await browser.executeSync(`document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));document.querySelector(arguments[0]+" input").value="Zoom history edit";`,[cell]);
  await browser.pressEnter();
  await browser.waitForText("#dirty-count","1 unsaved track");
  await invoke(browser,"set_zoom",{percent:150}); await waitZoom(browser,150);
  assert.equal(await browser.text("#dirty-count"),"1 unsaved track");
  await browser.click("#undo-action"); await browser.waitForText(cell,"Original title");
  await browser.waitForText("#dirty-count","0 unsaved tracks");
  await invoke(browser,"set_zoom",{percent:80}); await waitZoom(browser,80);
  const main = await browser.currentWindowHandle();
  await openFormatter(browser, main); await waitZoom(browser, 80);
  await zoomKey(browser, "="); await waitZoom(browser, 90);
  if (macMenus) assert.equal(await invoke(browser, "dispatch_e2e_menu_key", {key: ","}), true, "Cmd+, from the formatter opens the editor's Settings");
  await browser.switchToWindow(main); await waitZoom(browser, 90);
  if (macMenus) {
    await waitSettingsOpen(browser, true);
    await browser.pressEscape(); await waitSettingsOpen(browser, false);
  }
  assert.equal(await browser.executeSync('return document.querySelector("#zoom-level").value;'), "90");
  await invoke(browser, "set_zoom", {percent: 120});
  const formatter = (await browser.windowHandles()).find(handle => handle !== main);
  await browser.switchToWindow(formatter); await waitZoom(browser, 120);
  await browser.closeWindow();
  await browser.switchToWindow(main);
  await browser.executeAsync(`const done = arguments[arguments.length - 1]; Promise.all([window.__TAURI__.core.invoke("open_filename_formatter"), window.__TAURI__.core.invoke("step_zoom", {direction:-1})]).then(done);`);
  await openFormatter(browser, main); await waitZoom(browser, 110);
  await browser.closeWindow(); await browser.switchToWindow(main); await waitZoom(browser,110);
  const preference = path.join(appDataDirectory, "zoom-preference.json");
  rmSync(preference); mkdirSync(preference);
  const failedPersistence = await invoke(browser, "set_zoom", {percent: 130});
  assert.match(failedPersistence.warning, /Vauta could not save the setting/); await waitZoom(browser, 130);
  await browser.waitUntil(async () => (await browser.text("#status")).includes("Vauta could not save the setting"), 5000, "Expected preference failure message");
  rmSync(preference, {recursive: true});
  assert.equal((await invoke(browser, "set_zoom", {percent: 130})).warning, null);
  const previousApp = context.app;
  const restarted = await restart();
  browser = restarted.browser;
  assert.equal(context.app, restarted.app);
  assert.equal(context.browser, browser);
  assert.notEqual(context.app, previousApp, "Restart must publish the current app handle");
  assert.notEqual(previousApp.exitCode ?? previousApp.signalCode, null, "Restart must stop the previous app");
  assert.equal(context.app.exitCode, null);
  await waitZoom(browser, 130);
  await browser.waitForText("#track-count", "6 tracks");
  assert.equal(await browser.executeSync('return document.querySelector("#zoom-level").value;'), "130");
  for (const track of fixture.trackFixtures) {
    const unchanged = fixture.read(track.path);
    assert.deepEqual(unchanged.tags, track.tags); assert.equal(unchanged.audioHash, track.audioHash);
  }
}

export async function runZoomLayout(browser, fixture) {
  const directory = process.env.VAUTA_E2E_SCREENSHOT_DIR
    ? path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR) : path.join(fixture.directory, "zoom-qa");
  const capture = name => screenshot(browser, directory, name);
  await browser.waitForText("#track-count", "80 tracks");
  if (await browser.executeSync('return navigator.platform.startsWith("Mac");')) {
    assert.deepEqual(await invoke(browser, "get_e2e_zoom_menu"), [["Zoom In",true],["Zoom Out",true],["Actual Size",true]]);
    await zoomKey(browser, "="); await waitZoom(browser, 110);
    await zoomKey(browser, "0"); await waitZoom(browser, 100);
  }
  const main = await browser.currentWindowHandle();
  for (const [width,height] of [[1240,720],[960,480]]) {
    await invoke(browser, "set_zoom", {percent:100}); await waitZoom(browser,100);
    await invoke(browser,"set_e2e_zoom_window_size",{width,height});
    await browser.waitForNativeWindowSize(width, height); await waitZoom(browser,100);
    const size = await nativeSize(browser);
    for (const percent of [80,100,120,150]) {
      await invoke(browser, "set_zoom", {percent}); await waitZoom(browser,percent);
      assert.deepEqual(await nativeSize(browser),size,"Zoom must not resize the native window");
      for (const theme of ["light","dark"]) for (const layout of ["spotify","appleMusic"]) {
        await browser.executeSync(`document.querySelector('input[name="theme"][value="' + arguments[0] + '"]').checked=true;  const control=document.querySelector("#tag-layout"); control.value=arguments[1];control.dispatchEvent(new Event("change",{bubbles:true}));`,[theme,layout]);
        // Theme's delegated handler needs the radio as event.target.
        await browser.executeSync(`document.querySelector('input[name="theme"][value="' + arguments[0] + '"]').dispatchEvent(new Event("change",{bubbles:true}));`,[theme]);
        await waitZoom(browser,percent);
        const view = await browser.executeSync(`
          const inside = node => {const r=node.getBoundingClientRect();return r.left>=-1 && r.right<=innerWidth+1 && r.top>=-1 && r.bottom<=innerHeight+1;};
          const buttons = ["open-directory","remove-rows","undo-action","redo-action","find-action","find-menu-action","tools-menu-action","save-all","settings-action"];
          const selection=[...document.querySelectorAll("#selection-toolbar button")];
          const viewport = document.documentElement.getBoundingClientRect(); return {width:viewport.width,height:viewport.height,toolbar:document.querySelector("#app-toolbar").getBoundingClientRect().height,controls:buttons.every(id=>inside(document.getElementById(id))),selection:selection.every(inside),footer:inside(document.querySelector("body > footer")), gridHeight:document.querySelector("#grid-wrap").clientHeight};
        `);
        // WebKit page zoom quantizes bounds to fractional CSS pixels.
        assert(Math.abs(view.toolbar - 48) < 0.05, `Toolbar height changed: ${view.toolbar}`); assert(view.controls && view.selection && view.footer && view.gridHeight>0,JSON.stringify({percent,width,height,theme,layout,view}));
        await browser.click("#settings-action");
        assert(await browser.executeSync('const panel=document.querySelector("#settings-panel").getBoundingClientRect();const zoom=document.querySelector("#zoom-level").getBoundingClientRect();const viewport=document.documentElement.getBoundingClientRect();return panel.right<=viewport.right && panel.bottom<=viewport.bottom && zoom.right<=viewport.right && zoom.bottom<=viewport.bottom;'));
        await capture(`main-${width}-${percent}-${theme}-${layout}`);
        await browser.click("#settings-action");
        await browser.click("#find-action");
        const findView = await browser.executeSync('const r=document.querySelector("#find-bar").getBoundingClientRect();const viewport=document.documentElement.getBoundingClientRect(); return {right:r.right,bottom:r.bottom,width:viewport.right,height:viewport.bottom,children:[...document.querySelectorAll("#find-bar input, #find-bar button, #find-bar select")].filter(n=>n.offsetParent).map(n=>({id:n.id,left:n.getBoundingClientRect().left,right:n.getBoundingClientRect().right}))};');
        if (!(findView.right <= findView.width && findView.bottom < findView.height)) await capture("find-failure");
        assert(findView.right<=findView.width && findView.bottom<findView.height,JSON.stringify({percent,width,height,theme,layout,findView}));
        const closeLayout = await browser.executeSync(`
          const bar = document.querySelector("#find-bar");
          const close = document.querySelector("#close-find").getBoundingClientRect();
          const content = document.querySelector(".find-content").getBoundingClientRect();
          const row = document.querySelector(".find-row").getBoundingClientRect();
          return {inset: bar.getBoundingClientRect().right - close.right,
            padding: parseFloat(getComputedStyle(bar).paddingRight),
            gap: close.left - content.right, topOffset: close.top - row.top};
        `);
        assert(Math.abs(closeLayout.inset - closeLayout.padding) < 1 && closeLayout.gap >= 11.9
          && Math.abs(closeLayout.topOffset) < 1, JSON.stringify({percent,width,closeLayout}));
        assert(findView.children.every(control => control.left >= -1 && control.right <= findView.width + 1),
          JSON.stringify({percent,width,findView}));
        assertToolbarFits(await browser.executeSync(TOOLBAR_FIT_REPORT), {percent,width,theme,layout});
        await capture(`find-${width}-${percent}-${theme}-${layout}`);
        await browser.click("#close-find");
        await browser.executeSync('document.querySelector("#grid-wrap").scrollTop=1200;');
        await waitZoom(browser,percent);
        assert(await browser.executeSync(`return !!document.querySelector('tbody tr[data-row="25"]');`),"Virtual scroll must mount the destination rows");
        await browser.executeSync('document.querySelector("#grid-wrap").scrollTop=0;');
      }
    }
  }
  await invoke(browser,"set_zoom",{percent:100}); await waitZoom(browser,100);
  await openFormatter(browser,main);
  await browser.click("#use-open-files");
  await browser.waitForText("#count-ready","80");
  for(const [width,height] of [[940,680],[800,600]]) {
    await invoke(browser,"set_zoom",{percent:100}); await waitZoom(browser,100);
    await invoke(browser,"set_e2e_zoom_window_size",{width,height});
    await browser.waitForNativeWindowSize(width, height); await waitZoom(browser,100); const size=await nativeSize(browser);
    for(const percent of [80,100,150]) {
      await invoke(browser,"set_zoom",{percent}); await waitZoom(browser,percent);assert.deepEqual(await nativeSize(browser),size);
      for(const theme of ["light","dark"]) {
        await browser.executeSync('document.documentElement.classList.toggle("dark",arguments[0]==="dark");',[theme]);
        await browser.executeAsync("const done=arguments[arguments.length-1]; setTimeout(done,200);");
        await capture(`formatter-${width}-${percent}-${theme}`);
        const view=await browser.executeSync('const app=document.querySelector("#formatter-app"); const scheme=document.querySelector("#filename-scheme").getBoundingClientRect(); return {width:document.documentElement.getBoundingClientRect().right,appWidth:app.getBoundingClientRect().width,schemeRight:scheme.right,results:document.querySelector("#result-scroll").clientHeight};');
        assert(view.appWidth<=view.width && view.schemeRight<=view.width && view.results>0,JSON.stringify({percent,width,height,view}));
        const footerView = await browser.executeSync('const r=document.querySelector("#rename-files").getBoundingClientRect();const viewport=document.documentElement.getBoundingClientRect();const app=document.querySelector("#formatter-app");return {right:r.right,bottom:r.bottom,top:r.top,width:viewport.right,height:viewport.bottom,scrollTop:app.scrollTop,scrollHeight:app.scrollHeight};');
        await capture("formatter-footer-check");
        assert(footerView.right<=footerView.width && footerView.bottom<=footerView.height && footerView.top>=0,JSON.stringify({percent,width,height,theme,footerView}));
        await capture(`formatter-footer-${width}-${percent}-${theme}`);
        await browser.executeSync('const scroll=document.querySelector("#result-scroll");scroll.scrollTop=scroll.scrollHeight;');
        // Scroll events schedule row replacement separately from animation frames.
        let finalRows;
        try {
          await browser.waitUntil(async () => {
            finalRows = await browser.executeSync('const rows=document.querySelector("#result-rows");const scroll=document.querySelector("#result-scroll");return {count:rows.children.length,lastBottom:rows.lastElementChild.getBoundingClientRect().bottom,viewBottom:scroll.getBoundingClientRect().bottom,scrollTop:scroll.scrollTop,scrollHeight:scroll.scrollHeight,clientHeight:scroll.clientHeight,transform:rows.style.transform,rowHeight:rows.lastElementChild.getBoundingClientRect().height,lastFilename:rows.lastElementChild.querySelector(".filename").textContent};');
            return finalRows.count < 80 && Math.abs(finalRows.lastBottom-finalRows.viewBottom)<1;
          }, 5000, "Formatter final rows did not settle");
        } catch (error) {
          throw new Error(`Formatter final rows did not settle: ${JSON.stringify({width,height,percent,theme,finalRows})}`, {cause: error});
        }
        assert(finalRows.count < 80 && Math.abs(finalRows.lastBottom-finalRows.viewBottom)<1,`Formatter virtual scroll must mount the final rows: ${JSON.stringify(finalRows)}`);
        await browser.executeSync('document.querySelector("#result-scroll").scrollTop=0;');
        await browser.executeSync('document.querySelector("#formatter-app").scrollTop=0;');
      }
    }
  }
}


export async function runZoomMenuFallback(browser, fixture, context) {
  await browser.waitForText("#track-count", "1 track");
  await waitZoom(browser, 100);
  const mac = await browser.executeSync('return navigator.platform.startsWith("Mac");');
  if (mac) {
    assert.equal((await invoke(browser, "get_zoom")).nativeShortcuts, true);
    assert.deepEqual(await invoke(browser, "get_e2e_zoom_menu"), [["Zoom In",true],["Zoom Out",true],["Actual Size",true]]);
  }
  await zoomKey(browser, "="); await waitZoom(browser, 110);
  await zoomKey(browser, "0"); await waitZoom(browser, 100);
  browser = (await context.restart()).browser;
  await browser.waitForText("#track-count", "1 track");
  await waitZoom(browser, 100);
  const snapshot = await invoke(browser, "get_zoom");
  assert.equal(snapshot.nativeShortcuts, false);
  if (mac) assert.equal(await invoke(browser, "dispatch_e2e_menu_key", {key:"="}), false, "Failed setup leaves no native zoom accelerator");
  await browser.click("#settings-action"); await chooseZoom(browser, 120); await browser.click("#settings-action");
  const cell = 'tbody tr[data-row="0"] td[data-key="title"]';
  await browser.executeSync(`document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));const input=document.querySelector(arguments[0]+" input"); input.value="Retained fallback edit";input.focus();input.setSelectionRange(3,8);window.__zoomInput=input;`,[cell]);
  for (const [key, percent] of [["=",130],["+",140],["-",130],["0",100]]) {
    const previous = (await invoke(browser,"get_zoom")).revision;
    await zoomKey(browser,key); await waitZoom(browser,percent);
    assert.equal((await invoke(browser,"get_zoom")).revision,previous+1);
    assert.deepEqual(await browser.executeSync('return [document.activeElement===window.__zoomInput,window.__zoomInput.value,window.__zoomInput.selectionStart,window.__zoomInput.selectionEnd];'),[true,"Retained fallback edit",3,8]);
  }
  await browser.pressEscape(); await browser.waitForText("#dirty-count","0 unsaved tracks");
  const main=await browser.currentWindowHandle(); await openFormatter(browser,main); await waitZoom(browser,100);
  await zoomKey(browser,"="); await waitZoom(browser,110);
  await browser.switchToWindow(main); await waitZoom(browser,110);
  const unchanged=fixture.read(fixture.fixturePath);
  assert.deepEqual(unchanged.tags,fixture.trackFixtures[0].tags); assert.equal(unchanged.audioHash,fixture.trackFixtures[0].audioHash);
}
