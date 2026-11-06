import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { declared, declaredFirst } from "./helpers/css.js";

const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const rustSource = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const tauriConfig = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));

// Toolbar geometry is measured in a real webview by e2e/toolbar.e2e.js (runResponsiveToolbar):
// height, group order and overlap, command order, label compaction by width, the selection
// group and its count, and the Find layout at ten widths from 1400 down to 760 pixels.

test("default and minimum editor window sizes remain stable", () => {
  const windowConfig = tauriConfig.app.windows[0];

  assert.equal(windowConfig.width, 1240);
  assert.equal(windowConfig.height, 720);
  assert.equal(windowConfig.minWidth, 760);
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
