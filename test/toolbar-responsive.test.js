import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { toolbarLayoutIndex } from "../track-state.js";

const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const tauriConfig = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));

test("default and minimum window sizes remain stable as the toolbar compacts", () => {
  const windowConfig = tauriConfig.app.windows[0];

  assert.equal(windowConfig.width, 1240);
  assert.equal(windowConfig.height, 720);
  assert.equal(windowConfig.minWidth, 760);
  assert.equal(windowConfig.minHeight, 480);
});

test("toolbar chooses the least-collapsed measured layout that fits", () => {
  const requiredWidths = [1100, 1040, 980, 900];

  assert.equal(toolbarLayoutIndex(1200, requiredWidths), 0);
  assert.equal(toolbarLayoutIndex(1050, requiredWidths), 1);
  assert.equal(toolbarLayoutIndex(1000, requiredWidths), 2);
  assert.equal(toolbarLayoutIndex(900, requiredWidths), 3);
  assert.equal(toolbarLayoutIndex(700, requiredWidths), 3);
});

test("toolbar elements have a progressive collapse order with paired controls grouped", () => {
  const priorities = [...html.matchAll(/data-toolbar-priority="(\d+)"/g)]
    .map(match => Number(match[1]))
    .sort((left, right) => left - right);

  assert.deepEqual(priorities, [1, 2, 3, 4, 5, 6, 6, 7, 7, 8, 9]);
  assert.match(html, /class="brand-name" data-toolbar-priority="1" data-toolbar-mode="hide"/);
  assert.match(html, /src="\.\/app-icon\.png" alt="" data-tauri-drag-region/);
  assert.doesNotMatch(html, /src="\.\/app-icon\.png"[^>]*data-toolbar-(?:priority|mode)/);
  assert.match(html, /id="copy-selected"[^>]*data-toolbar-priority="6"/);
  assert.match(html, /id="paste-selected"[^>]*data-toolbar-priority="6"/);
  assert.match(html, /id="undo-action"[^>]*data-toolbar-priority="7"/);
  assert.match(html, /id="redo-action"[^>]*data-toolbar-priority="7"/);
  assert.match(html, /class="find-toolbar" data-toolbar-priority="8" data-toolbar-mode="compact"/);
  assert.match(html, /id="find-action"[\s\S]+?id="find-menu-action"[\s\S]+?id="find-menu"/);
  assert.match(html, /class="tools-toolbar toolbar-compact" data-toolbar-priority="9" data-toolbar-mode="compact"/);
});

test("clean-list action supports the same compact presentation as other actions", () => {
  assert.match(
    html,
    /id="clean-list" class="toolbar-compact" data-toolbar-priority="2" data-toolbar-mode="compact"[^>]*>[\s\S]*?<svg class="button-icon"[^>]*>[\s\S]*?<span class="button-label">Clean list<\/span>/,
  );
  assert.doesNotMatch(html, /clean-list-broom|clean-list-icon/);
});

test("revert and clean-list use the shared centered inline SVG treatment", () => {
  assert.match(html, /id="revert-selected"[\s\S]+?<svg class="button-icon" viewBox="0 0 24 24"[^>]*><path d="M3 12a9 9/);
  assert.match(html, /id="clean-list"[\s\S]+?<svg class="button-icon" viewBox="0 0 24 24"/);
  assert.doesNotMatch(stylesheet, /clean-list-icon|filter:invert/);
});

test("toolbar measures every presentation and responds to its own width", () => {
  assert.match(source, /toolbarTargetGroups = \[\.\.\.toolbar\.querySelectorAll\("\[data-toolbar-priority\]"\)\][\s\S]+?\.reduce\(/);
  assert.match(source, /toolbarRequiredWidths = \[requiredToolbarWidth\(\)\]/);
  assert.match(source, /toolbarTargetGroups\.forEach\(\(group\) => \{[\s\S]+?toolbarRequiredWidths\.push\(requiredToolbarWidth\(\)\)/);
  assert.match(source, /new ResizeObserver\(scheduleToolbarLayout\)\.observe\(toolbar\)/);
  assert.match(source, /toolbarLayoutIndex\(availableToolbarWidth\(\), toolbarRequiredWidths\)/);
});

test("toolbar controls cannot shrink, wrap, or collapse through one shared breakpoint", () => {
  assert.match(stylesheet, /\.toolbar-leading, \.toolbar-actions \{[^}]*flex:none;/);
  assert.match(stylesheet, /\.toolbar-actions button \{[^}]*flex:none;[^}]*white-space:nowrap;/);
  assert.match(stylesheet, /\.toolbar-item-hidden \{ display:none !important; \}/);
  assert.match(stylesheet, /\.toolbar-item-compact \.button-label \{ display:none; \}/);
  assert.match(stylesheet, /\.find-toolbar, \.tools-toolbar \{[^}]*display:flex;/);
  assert.doesNotMatch(stylesheet, /@media[\s\S]+?toolbar-compact/);
});

test("toolbar menus stack above the sticky spreadsheet header", () => {
  assert.match(stylesheet, /\.toolbar \{[^}]*position:relative;[^}]*z-index:4;/);
  assert.match(stylesheet, /\.toolbar-menu \{[^}]*position:absolute;[^}]*z-index:30;/);
  assert.match(stylesheet, /th \{[^}]*position:sticky;[^}]*z-index:1;/);
});

test("Find and Replace use one centered, compact, aligned control group", () => {
  assert.match(html, /id="find-bar"[\s\S]+?class="find-content"[\s\S]+?class="find-row"[\s\S]+?id="replace-row"/);
  assert.match(stylesheet, /\.find-bar \{[^}]*padding:4px 16px;/);
  assert.match(stylesheet, /\.find-content \{[^}]*width:max-content;[^}]*max-width:100%;[^}]*margin:0 auto;/);
  assert.match(stylesheet, /\.find-bar label \{[^}]*width:56px;[^}]*text-align:left;/);
  assert.match(stylesheet, /\.find-bar input \{[^}]*width:clamp\(180px, 27\.6vw, 336px\);[^}]*flex:none;/);
  assert.doesNotMatch(stylesheet, /\.replace-row input \{/);
});

test("standalone brand icon keeps a full toolbar-icon size", () => {
  assert.match(stylesheet, /\.brand img \{[^}]*width:24px;[^}]*height:24px;[^}]*flex:none;/);
  assert.doesNotMatch(html, /src="\.\/app-icon\.png"[^>]*toolbar-item-/);
});
