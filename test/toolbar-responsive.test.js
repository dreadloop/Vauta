import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const stylesheet = await readFile(new URL("../styles.css", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const trackState = await readFile(new URL("../track-state.js", import.meta.url), "utf8");
const rustSource = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const tauriConfig = JSON.parse(await readFile(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));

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

test("the primary toolbar is a fixed command row without duplicate window branding", () => {
  assert.match(html, /id="app-toolbar" class="toolbar"[\s\S]+?class="toolbar-leading"[\s\S]+?class="toolbar-center"[\s\S]+?class="toolbar-actions"/);
  assert.match(stylesheet, /\.toolbar \{[^}]*--toolbar-padding:\s*12px;[^}]*height:\s*48px;[^}]*padding:\s*0 var\(--toolbar-padding\);[^}]*display:\s*grid;[^}]*grid-template-columns:\s*max-content minmax\(0, 1fr\) max-content;/);
  assert.doesNotMatch(html, /class="brand(?:\s|\")|class="brand-name(?:\s|\")/);
  assert.match(html, /class="empty-mark"><svg viewBox="0 0 100 100" aria-hidden="true">/);
  assert.doesNotMatch(html, /data-toolbar-(?:priority|mode)/);
  assert.doesNotMatch(source, /toolbarRequiredWidths|toolbarTargetGroups|scheduleToolbarLayout|toolbarLayoutIndex/);
  assert.doesNotMatch(trackState, /toolbarLayoutIndex/);
});

test("Tauri alone owns toolbar and recovery drag gestures", () => {
  assert.match(html, /id="app-toolbar" class="toolbar" data-tauri-drag-region="deep"/);
  assert.match(html, /id="window-drag-region" class="window-drag-region" data-tauri-drag-region="deep"/);
  assert.doesNotMatch(source, /\.startDragging\(|\.toggleMaximize\(/);
});

test("Remove follows Open while the remaining selection actions stay centered", () => {
  assert.match(html, /class="toolbar-leading"[\s\S]+?id="open-directory"[\s\S]+?id="remove-rows" class="toolbar-remove"[\s\S]+?class="toolbar-center"/);
  assert.match(html, /class="toolbar-center"[\s\S]+?id="selection-toolbar" class="selection-toolbar" role="toolbar"[\s\S]+?class="toolbar-actions"/);
  assert.match(html, /class="toolbar-actions"[\s\S]+?id="undo-action"[\s\S]+?id="redo-action"[\s\S]+?id="find-action"[\s\S]+?id="tools-menu-action"[\s\S]+?id="save-all"[\s\S]+?id="settings-action"/);
  const selectionToolbar = html.match(/id="selection-toolbar" class="selection-toolbar" role="toolbar"[\s\S]+?<\/div>/)?.[0] ?? "";
  for (const id of ["selection-count", "revert-selected", "copy-selected", "paste-selected", "clear-tag", "clear-selection-action"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(selectionToolbar, /id="remove-rows"/);
  assert.doesNotMatch(source, /showSelectionTools|selectionToolbar\.classList\.toggle\("hidden"/);
  assert.match(source, /\$\("#clear-selection-action"\)\.disabled = selectedCount === 0 \|\| blocked;/);
  assert.doesNotMatch(source, /findToolbar\.classList\.toggle/);
  assert.match(source, /\$\("#clear-selection-action"\)\.onclick = clearUserSelection;/);
});

test("drag-select defers selection toolbar refreshes to one scheduled frame and flushes on release", () => {
  assert.match(source, /function scheduleSelectionControlsRefresh\(\) \{[\s\S]+?selectionControlsFrame = scheduleUiCallback\(\(\) => \{\s+selectionControlsFrame = null;\s+updateSelectionControls\(\);\s+\}\);/);
  assert.match(source, /selectRange\(selectionAnchor, target, selectionAdditiveDrag, false, true\);/);
  assert.match(source, /if \(deferControls\) scheduleSelectionControlsRefresh\(\);\s+else updateSelectionControls\(\);/);
  assert.match(source, /selectionControlsFrame !== null\) cancelUiCallback\(selectionControlsFrame\);\s+selectionControlsFrame = null;\s+updateSelectionControls\(\);/);
});

test("selection drag records the starting scroll offset and re-renders only after the grid scrolled", () => {
  assert.match(source, /let selectionDragStartScrollTop = null;/);
  assert.match(source, /selectionDragOrigin = \{ x: e\.clientX, y: e\.clientY \};\s+selectionDragStartScrollTop = grid\.scrollTop;/);
  assert.match(source, /selectionDragOrigin = null;\s+selectionDragStartScrollTop = null;/);
  assert.match(source, /const gridScrolled = grid\.scrollTop !== selectionDragStartScrollTop;\s+cancelSelectionDrag\(\);\s+if \(gridScrolled\) render\(\);/);
});

test("secondary maintenance actions live in Tools while history and saving stay immediate", () => {
  assert.match(html, /id="tools-menu"[\s\S]+?data-tool="filename-formatter"[\s\S]+?class="toolbar-menu-icon"[\s\S]+?id="clean-list"[\s\S]+?class="toolbar-menu-icon"/);
  assert.match(html, /class="history-actions"[\s\S]+?id="undo-action"[\s\S]+?id="redo-action"/);
  assert.match(html, /id="save-all" class="toolbar-save"/);
  assert.match(html, /id="settings-action" class="settings-action"/);
  assert.match(source, /cleanList\.onclick = \(\) => \{\s*closeToolsMenu\(\);/);
});

test("narrow windows compact labels without hiding interaction points", () => {
  assert.match(stylesheet, /@media \(max-width: 1100px\) \{[\s\S]+?\.toolbar-remove \.button-label,[\s\S]+?\.selection-toolbar \.button-label \{\s*display:\s*none;/);
  assert.match(stylesheet, /@media \(max-width: 940px\) \{[\s\S]+?\.toolbar-open \.button-label,[\s\S]+?\.toolbar-save #save-label \{\s*display:\s*none;/);
  assert.doesNotMatch(stylesheet, /\.toolbar-item-hidden|\.toolbar-item-compact/);
  for (const id of ["open-directory", "remove-rows", "find-action", "find-menu-action", "tools-menu-action", "undo-action", "redo-action", "save-all", "settings-action"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test("toolbar menus stack above the sticky spreadsheet header", () => {
  assert.match(stylesheet, /\.toolbar \{[^}]*position:\s*relative;[^}]*z-index:\s*4;/);
  assert.match(stylesheet, /\.toolbar-menu \{[^}]*position:\s*absolute;[^}]*z-index:\s*30;/);
  assert.match(stylesheet, /th \{[^}]*position:\s*sticky;[^}]*z-index:\s*1;/);
});

test("Find and Replace remain one compact transient control group", () => {
  assert.match(html, /id="find-bar"[\s\S]+?class="find-content"[\s\S]+?class="find-row"[\s\S]+?id="replace-row"/);
  assert.match(stylesheet, /\.find-bar \{[^}]*min-height:\s*44px;[^}]*padding:\s*7px 16px;/);
  assert.match(stylesheet, /\.find-content \{[^}]*width:\s*max-content;[^}]*max-width:\s*100%;[^}]*margin:\s*0 auto;/);
  assert.match(stylesheet, /\.find-bar input \{[^}]*width:\s*clamp\(180px, 27\.6vw, 336px\);/);
});

test("artwork leads the editable metadata hierarchy and anchors compact rows", () => {
  assert.match(trackState, /spotify: Object\.freeze\(\["coverPath", "title", "artist", "album", "filename"\]\)/);
  assert.match(trackState, /appleMusic: Object\.freeze\(\["coverPath", "title", "artist", "albumArtist", "album", "genre", "trackNumber", "filename"\]\)/);
  assert.match(html, /<col data-column="row" \/><col data-column="cover_path" \/><col data-column="title" \/><col data-column="artist" \/><col data-column="album" \/><col data-column="filename" \/>/);
  assert.match(stylesheet, /th \{[^}]*height:\s*36px;/);
  assert.match(stylesheet, /td \{[^}]*height:\s*44px;/);
  assert.match(source, /const ROW_HEIGHT = 44;\s*const HEADER_HEIGHT = 36;/);
  assert.match(stylesheet, /\.cover \{[^}]*width:\s*36px;[^}]*height:\s*36px;/);
});

test("virtual scroll reuses a cached viewport height instead of re-reading layout per event", () => {
  const visibleRangeFunction = source.match(/function currentVisibleRange\(overscan = 0\) \{\s+return visibleRowRange\(state\.tracks\.length, grid\.scrollTop, viewportHeight\(\), ROW_HEIGHT, HEADER_HEIGHT, overscan\);\s+\}/);
  assert(visibleRangeFunction, "currentVisibleRange should read the cached viewport height");
  assert.doesNotMatch(visibleRangeFunction[0], /grid\.clientHeight/);
  assert.match(source, /function viewportHeight\(\) \{\s+return cachedViewportHeight \?\? grid\.clientHeight;\s+\}/);
  assert.match(source, /new ResizeObserver\(\(\) => \{\s+cachedViewportHeight = grid\.clientHeight;\s+applyColumnWidths\(\);\s+scheduleVirtualRender\(\);\s+\}\)\.observe\(grid\)/);
});
