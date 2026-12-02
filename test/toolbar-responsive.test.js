import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { declared, declaredFirst } from "./helpers/css.js";
import { installToolbarFit, TOOLBAR_DENSITIES } from "../toolbar-fit.js";

const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const rustSource = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const tauriConfig = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));

// Toolbar geometry is measured in a real webview by e2e/toolbar.e2e.js (runResponsiveToolbar):
// height, group order and overlap, command order, the order labels collapse in, clipping, the
// selection group and its count, and the Find layout at ten widths from 1400 down to 760 pixels.
// e2e/zoom.e2e.js repeats the fit checks at 80, 100, 120, and 150% zoom in both window sizes.

test("default and minimum editor window sizes remain stable", () => {
  const windowConfig = tauriConfig.app.windows[0];

  assert.equal(windowConfig.width, 1240);
  assert.equal(windowConfig.height, 720);
  assert.equal(windowConfig.minWidth, 960);
  assert.equal(windowConfig.minHeight, 480);
  assert.equal(windowConfig.title, "Vauta");
  assert.equal(windowConfig.decorations, true);
  assert.equal(windowConfig.titleBarStyle, "Visible");
  assert.equal(windowConfig.hiddenTitle, false);
  assert.equal(windowConfig.trafficLightPosition, undefined);
  assert.match(rustSource, /window\.title_bar_style = tauri::TitleBarStyle::Overlay;\s*window\.hidden_title = true;/);
  assert.doesNotMatch(rustSource, /keep_traffic_lights_visible_when_zooming|performZoom:/);
});

test("the primary toolbar has no duplicate window branding and no priority-driven hiding", () => {
  // The macOS traffic lights sit this far from the window edge, and Open starts after them.
  assert.equal(declaredFirst(stylesheet, ".toolbar", "--toolbar-padding"), "12px");
  assert.doesNotMatch(html, /class="brand(?:\s|\")|class="brand-name(?:\s|\")/);
  assert.doesNotMatch(html, /data-toolbar-(?:priority|mode)/);
});

test("Tauri alone owns toolbar and recovery drag gestures", () => {
  assert.match(html, /id="app-toolbar" class="toolbar" data-tauri-drag-region="deep"/);
  assert.match(html, /id="window-drag-region" class="window-drag-region" data-tauri-drag-region="deep"/);
  assert.doesNotMatch(source, /\.startDragging\(|\.toggleMaximize\(/);
});

test("every toolbar command and selection action keeps its element", () => {
  const ids = [
    "open-directory", "remove-rows", "undo-action", "redo-action", "find-action", "find-menu-action", "tools-menu-action", "save-all", "settings-action",
    "selection-count", "revert-selected", "copy-selected", "paste-selected", "clear-tag", "clear-selection-action",
  ];
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `${id} is missing from index.html`);
  assert.match(html, /id="save-all" class="toolbar-save"/);
  assert.match(html, /id="settings-action" class="settings-action"/);
  assert.match(html, /id="tools-menu"[\s\S]+?data-tool="filename-formatter"[\s\S]+?id="clean-list"/);
});

test("toolbar menus stack above the sticky spreadsheet header", () => {
  const stack = (selector, property = "z-index") => Number(declared(stylesheet, selector, property));
  assert.equal(declared(stylesheet, ".toolbar", "position"), "relative");
  assert.equal(declared(stylesheet, ".toolbar-menu", "position"), "absolute");
  assert.equal(declared(stylesheet, "th", "position"), "sticky");
  assert(stack(".toolbar") > stack("th"), "the toolbar, which holds the menus, must stack above the header");
  assert(stack(".toolbar-menu") > stack("th"), "an open menu must stack above the header");
});

// Widths that the toolbar groups take at each label density, from the 150%-zoom render.
const groupWidths = {
  "": { leading: 171, actions: 375, selection: 318 },
  selection: { leading: 171, actions: 375, selection: 138 },
  "selection secondary": { leading: 112, actions: 283, selection: 138 },
  "selection secondary primary": { leading: 62, actions: 208, selection: 138 },
};

function fakeToolbar(width) {
  const observers = [];
  const listeners = {};
  const toolbar = { dataset: {}, clientWidth: width, ownerDocument: { documentElement: {} } };
  const widths = () => groupWidths[toolbar.dataset.compact];
  const elements = {
    ".toolbar-leading": { getBoundingClientRect: () => ({ width: widths().leading }) },
    ".toolbar-actions": { getBoundingClientRect: () => ({ width: widths().actions }) },
    // scrollWidth leaves out the group's two 1px borders.
    ".selection-toolbar": { get scrollWidth() { return widths().selection; }, offsetWidth: 140, clientWidth: 138 },
  };
  toolbar.querySelector = selector => elements[selector];
  const fit = installToolbarFit({
    toolbar,
    view: { addEventListener: (type, listener) => { listeners[type] = listener; } },
    ResizeObserver: class { constructor(callback) { observers.push(callback); } observe() {} },
    MutationObserver: class { constructor(callback) { observers.push(callback); } observe() {} },
    getComputedStyle: () => ({ paddingLeft: "84px", paddingRight: "12px" }),
  });
  return {
    toolbar, fit,
    resize(next, notify = observers[0]) { toolbar.clientWidth = next; notify(); },
    windowResize: () => listeners.resize,
    rootChange: () => observers[1],
  };
}

test("the toolbar keeps every label that fits and collapses tiers in one order", () => {
  const h = fakeToolbar(1240);
  assert.equal(h.toolbar.dataset.compact, "");
  // Each width is the smallest that fits that density with 16 pixels beside the selection group.
  for (const [width, density, narrower] of [
    [994, "", "selection"],
    [814, "selection", "selection secondary"],
    [663, "selection secondary", "selection secondary primary"],
  ]) {
    h.resize(width);
    assert.equal(h.toolbar.dataset.compact, density, `${width}px`);
    h.resize(width - 1);
    assert.equal(h.toolbar.dataset.compact, narrower, `${width - 1}px`);
  }
  assert.deepEqual(TOOLBAR_DENSITIES, ["", "selection", "selection secondary", "selection secondary primary"]);
});

test("a hidden toolbar keeps its last density", () => {
  const h = fakeToolbar(1240);
  h.resize(0);
  assert.equal(h.toolbar.dataset.compact, "");
});

test("a page zoom change refits even when ResizeObserver stays silent", () => {
  // WebKit does not report page zoom to ResizeObserver; the window resize event and the
  // root's zoom, inset, and fullscreen attributes still refit the toolbar.
  const h = fakeToolbar(640);
  assert.equal(h.toolbar.dataset.compact, "selection secondary primary");
  h.resize(960, h.windowResize());
  assert.equal(h.toolbar.dataset.compact, "selection");
  h.resize(1240, h.rootChange());
  assert.equal(h.toolbar.dataset.compact, "");
});
