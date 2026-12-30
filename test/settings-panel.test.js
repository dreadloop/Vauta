import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { saveCustomLayoutFields, savePinnedColumn, saveRowSize, saveTagLayout, storedCustomLayoutFields, storedPinnedColumn, storedRowSize, storedTagLayout } from "../settings-panel.js";
import * as state from "../track-state.js";
import { keyEvent } from "./helpers/fake-dom.js";
import { sourceSection } from "./helpers/source-section.js";
import { memoryStorage, settingsHarness } from "./helpers/settings-panel.js";

const [html, source, stylesheet] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
]);

test("the fixed toolbar settings entry opens an accessible theme panel", () => {
  assert.match(html, /id="settings-action"[^>]*aria-label="Settings"[^>]*aria-controls="settings-panel"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /id="settings-action"[^>]*data-toolbar-(?:priority|mode)/);
  assert.match(html, /id="settings-panel"[^>]*role="dialog"[^>]*aria-labelledby="settings-title"[^>]*tabindex="-1"/);
  assert.match(stylesheet, /\.settings-panel:focus \{\s*outline:\s*none;/);
  assert.match(html, /id="dark-mode"[^>]*role="radiogroup"[^>]*aria-labelledby="dark-mode-label"/);
  assert.match(html, /<input type="radio" name="theme" value="auto"[^>]*><span>Auto<\/span>[\s\S]+?<input type="radio" name="theme" value="light"[^>]*><span>Light<\/span>[\s\S]+?<input type="radio" name="theme" value="dark"[^>]*><span>Dark<\/span>/);
  assert.doesNotMatch(html, /dark-mode-description|Use a dark appearance/);
  const layoutSelect = html.match(/<select id="tag-layout" aria-label="Tag layout">([\s\S]+?)<\/select>/)?.[1];
  assert(layoutSelect);
  assert.deepEqual([...layoutSelect.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)]
    .map(([, value, label]) => [value, label]), [["spotify", "Spotify"], ["appleMusic", "Apple Music"], ["custom", "Custom"]]);
  // The Custom layout's columns stay one click away, whichever layout is active.
  // Edit… applies only to the Custom layout, so its row starts hidden.
  assert.match(html, /<div id="custom-layout-row" class="settings-row hidden">/);
  assert.match(html, /<span id="custom-layout-label"[^>]*>Custom layout<\/span><\/div>\s*<button id="edit-custom-layout"[^>]*aria-haspopup="dialog"[^>]*aria-labelledby="edit-custom-layout custom-layout-label"[^>]*>Edit…<\/button>/);
  assert.match(html, /id="custom-layout-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="custom-layout-title"/);
  // The note explains the list, so it follows the options.
  assert.match(html, /<div id="custom-layout-groups"[^>]*><\/div><p id="custom-layout-summary" class="modal-note">/);
  const panelStyles = stylesheet.match(/\.settings-panel \{[^}]*\}/)?.[0] || "";
  assert.match(panelStyles, /z-index:\s*35;/);
  assert.match(panelStyles, /border-radius:\s*var\(--radius-panel\);/);
  for (const id of ["zoom-level", "tag-layout"]) {
    assert.match(html, new RegExp(`<span class="select-field">\\s*<select id="${id}"[\\s\\S]+?</select>\\s*<svg class="select-chevron"[^>]*aria-hidden="true">`), `${id} must use the shared select field`);
  }
  assert.match(stylesheet, /\.select-field select \{[^}]*appearance:\s*none;/);
  // Escape, the Settings button, and clicking outside close the panel, as with the toolbar menus.
  assert.doesNotMatch(html, /close-settings|Close settings/);
});

function startupLayout(storedValue, customFields) {
  const storage = memoryStorage({
    ...(storedValue === undefined ? {} : { "vauta-tag-layout": storedValue }),
    ...(customFields === undefined ? {} : { "vauta-custom-layout": JSON.stringify(customFields) }),
  });
  const context = {
    localStorage: storage, storedTagLayout, storedCustomLayoutFields, storedRowSize, fieldsForTagLayout: state.fieldsForTagLayout,
    searchableFieldsForTagLayout: state.searchableFieldsForTagLayout, document: { documentElement: { dataset: {} } },
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "const settingsStorage =", "const state = {"), context);
  return JSON.parse(vm.runInContext("JSON.stringify({ tagLayout, editable, searchable })", context));
}

test("the editor starts on the stored tag layout with its editable and searchable fields", () => {
  assert.deepEqual(startupLayout("appleMusic"), {
    tagLayout: "appleMusic",
    editable: [...state.fieldsForTagLayout("appleMusic")],
    searchable: [...state.searchableFieldsForTagLayout("appleMusic")],
  });
  for (const stored of [undefined, "unknown", "spotify"]) {
    assert.equal(startupLayout(stored).tagLayout, "spotify", String(stored));
  }
  assert.deepEqual(startupLayout(undefined).editable, [...state.fieldsForTagLayout("spotify")]);
  assert.deepEqual(startupLayout("custom", ["comment", "year"]).editable, ["coverPath", "title", "year", "comment", "filename"]);
  assert.deepEqual(startupLayout("custom").editable, [...state.fieldsForTagLayout("appleMusic")], "Custom starts from Apple Music");
});

test("the Custom layout's fields persist as JSON and ignore unknown or unreadable values", () => {
  const storage = memoryStorage();
  assert.equal(storedCustomLayoutFields(() => storage), null);
  saveCustomLayoutFields(() => storage, ["year", "comment"]);
  assert.equal(storage.getItem("vauta-custom-layout"), '["year","comment"]');
  assert.deepEqual(storedCustomLayoutFields(() => storage), ["year", "comment"]);
  storage.setItem("vauta-custom-layout", '["title","nope","bpm"]');
  assert.deepEqual(storedCustomLayoutFields(() => storage), ["bpm"]);
  storage.setItem("vauta-custom-layout", "{not json");
  assert.equal(storedCustomLayoutFields(() => storage), null);
  assert.equal(storedCustomLayoutFields(() => { throw new Error("storage blocked"); }), null);
  const warnings = [];
  saveCustomLayoutFields(() => ({ setItem() { throw new Error("quota"); } }), [], (message, error) => warnings.push([message, error.message]));
  assert.deepEqual(warnings, [["Could not save the custom layout", "quota"]]);
});

function layoutHarness({ layout = "spotify", sort = { column: null, direction: 0 }, selectedCells = [[1, "title"], [1, "albumArtist"]], editing = null } = {}) {
  const log = [];
  const rowClasses = new Set(["hidden"]);
  const row = { classList: { toggle(name, on) { if (on) rowClasses.add(name); else rowClasses.delete(name); }, contains: name => rowClasses.has(name) } };
  const fields = state.fieldsForTagLayout(layout);
  const selected = state.createCellSelection(state.fieldsForTagLayout("appleMusic"));
  for (const [id, key] of selectedCells) selected.addCell(id, key);
  const spacer = { firstElementChild: { colSpan: 0 } };
  const context = {
    ...state, tagLayout: layout, customLayout: null, customLayoutRow: row, editable: [...fields], searchable: [...state.searchableFieldsForTagLayout(layout)],
    selectionAnchor: { row: 0, key: "albumArtist" }, activeCell: { row: 0, key: "albumArtist" }, selectionRect: {},
    renderedRowsByIndex: null, renderedRowsByTrackId: null, renderedRange: null, renderedStructureVersion: 0,
    state: { editing, selected, sort }, tagLayoutControl: { value: "" }, settingsStorage: () => "storage",
    finishActiveEdit: () => true, stopEditing: () => log.push("stopEditing"),
    applyCurrentSort: () => log.push("applyCurrentSort"),
    find: {
      dropUnsearchableField: () => log.push("find.dropUnsearchableField"), rebuildFieldOptions: () => log.push("find.rebuildFieldOptions"),
      refreshResults: options => log.push(`find.refreshResults:${options.preserveViewport}:${options.reveal}`),
    },
    rebuildGridColumns: () => log.push("rebuildGridColumns"), topSpacer: spacer, bottomSpacer: { firstElementChild: { colSpan: 0 } },
    body: { replaceChildren: () => log.push("body.replaceChildren") }, invalidatedCells: { clear: () => log.push("invalidatedCells.clear") },
    invalidateSelectionBounds: () => log.push("invalidateSelectionBounds"),
    saveTagLayout: (storage, value) => log.push(`save:${storage()}:${value}`), render: () => log.push("render"),
  };
  vm.createContext(context);
  vm.runInContext(functionSource("function applyTagLayout(", "find.rebuildFieldOptions();\nconst customLayoutDialog"), context);
  return { context, log };
}

test("switching the tag layout rebuilds fields, selection, columns, and Find options, then persists", () => {
  const { context, log } = layoutHarness();
  context.applyTagLayout("appleMusic", { persist: true });
  assert.equal(context.tagLayout, "appleMusic");
  assert.deepEqual(JSON.parse(JSON.stringify(context.editable)), [...state.fieldsForTagLayout("appleMusic")]);
  assert.equal(context.tagLayoutControl.value, "appleMusic");
  assert.equal(context.state.selected.hasCell(1, "albumArtist"), true);
  assert.deepEqual(log.filter(entry => /^(find\.(drop|rebuild)|rebuildGridColumns|render|save)/.test(entry)),
    ["find.dropUnsearchableField", "find.rebuildFieldOptions", "rebuildGridColumns", "save:storage:appleMusic", "render"]);
  assert.equal(context.topSpacer.firstElementChild.colSpan, context.editable.length + 1);
});

test("the Custom layout's Edit… row shows only while Custom is active", () => {
  const { context } = layoutHarness();
  context.applyTagLayout("custom");
  assert.equal(context.customLayoutRow.classList.contains("hidden"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(context.editable)), [...state.fieldsForTagLayout("appleMusic")], "Custom starts from the Apple Music columns");
  context.applyTagLayout("appleMusic");
  assert.equal(context.customLayoutRow.classList.contains("hidden"), true);
});

test("switching to a layout without a selected field drops that selection, anchor, sort, and editor", () => {
  const { context, log } = layoutHarness({
    layout: "appleMusic", sort: { column: "album_artist", direction: 1 },
    selectedCells: [[1, "title"], [1, "albumArtist"]], editing: { trackId: 1, key: "albumArtist" },
  });
  context.applyTagLayout("spotify");
  assert.equal(context.state.selected.hasCell(1, "title"), true);
  assert.equal(context.state.selected.size, 1, "the cell in the hidden column leaves the selection");
  assert.equal(context.selectionAnchor, null);
  assert.equal(context.activeCell, null);
  assert.deepEqual(JSON.parse(JSON.stringify(context.state.sort)), { column: null, direction: 0 });
  assert.ok(log.includes("applyCurrentSort"));
  assert.ok(log.includes("stopEditing"));
  assert.ok(!log.some(entry => entry.startsWith("save:")), "nothing is stored unless the caller asks");
});

test("choosing the active tag layout again only persists it", () => {
  const { context, log } = layoutHarness();
  context.applyTagLayout("spotify", { persist: true });
  assert.deepEqual(log, ["save:storage:spotify"]);
  log.length = 0;
  context.applyTagLayout("spotify");
  assert.deepEqual(log, []);
  context.applyTagLayout("spotify", { force: true });
  assert.ok(log.includes("rebuildGridColumns"), "force rebuilds even for the same layout");
});

test("main.js hands the Settings panel its elements, storage, layout, and menu closers", () => {
  const environment = {
    document: {}, window: {}, settingsStorage() {}, settingsAction: {}, settingsPanel: {}, darkMode: {}, tagLayoutControl: {},
    tagLayout: "appleMusic", applyTagLayout() {}, find: { closeMenu() {}, rebuildFieldOptions() {} }, closeToolsMenu() {},
    rowSize: "comfortable", applyRowSize() {}, isMacOS: true,
    $: selector => ({ selector }),
  };
  let options;
  const context = { ...environment, installSettingsPanel: received => { options = received; return { close() {} }; } };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "const { close: closeSettingsPanel, toggle: toggleSettingsPanel } = installSettingsPanel(", "$(\"#confirm-cover-without-undo\")"), context);
  assert.equal(options.getStorage, environment.settingsStorage);
  assert.equal(options.action, environment.settingsAction);
  assert.equal(options.panel, environment.settingsPanel);
  assert.equal("closeButton" in options, false);
  assert.equal(options.themeGroup, environment.darkMode);
  assert.equal(options.tagLayoutControl, environment.tagLayoutControl);
  assert.equal(options.tagLayout, "appleMusic");
  assert.equal(options.applyTagLayout, environment.applyTagLayout);
  assert.equal(options.closeFindMenu, environment.find.closeMenu);
  assert.equal(options.closeToolsMenu, environment.closeToolsMenu);
  assert.deepEqual(options.rowSizeGroup, { selector: "#row-size" });
  assert.equal(options.rowSize, "comfortable");
  assert.equal(options.applyRowSize, environment.applyRowSize);
  assert.equal(options.setNativeTheme, undefined, "the macOS title bar is part of the toolbar");
});

test("Row size is a Compact and Comfortable choice in Settings, between Theme and Zoom", () => {
  assert.match(html, /<span id="row-size-label" class="settings-label">Row size<\/span><\/div>\s*<div id="row-size" class="theme-segmented" role="radiogroup" aria-labelledby="row-size-label">/);
  assert.match(html, /<input type="radio" name="row-size" value="compact"[^>]*><span>Compact<\/span>[\s\S]+?<input type="radio" name="row-size" value="comfortable"[^>]*><span>Comfortable<\/span>/);
  // The two switches sit together above the two dropdowns.
  const order = ['id="dark-mode"', 'id="row-size"', 'id="zoom-level"', 'id="tag-layout"'].map(id => html.indexOf(id));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "Theme, Row size, Zoom, Tag layout");
});

test("the stored row size starts checked, and a choice is applied and stored", () => {
  const storage = memoryStorage();
  const h = settingsHarness({ storage, rowSize: "comfortable" });
  assert.equal(h.rowSizeRadios.comfortable.checked, true);
  assert.equal(h.rowSizeRadios.compact.checked, false);
  h.rowSizeGroup.emit("change", { target: { name: "row-size", value: "compact" } });
  assert.deepEqual(h.log.rowSizes, ["compact"]);
  assert.equal(storage.values.get("vauta-row-size"), "compact");
  h.rowSizeGroup.emit("change", { target: { name: "other", value: "comfortable" } });
  assert.deepEqual(h.log.rowSizes, ["compact"], "changes from other controls in the group are ignored");
});

test("the row size falls back to Compact for unknown values and unavailable storage", () => {
  const storageWith = value => () => memoryStorage(value === undefined ? {} : { "vauta-row-size": value });
  assert.equal(storedRowSize(storageWith("comfortable")), "comfortable");
  for (const value of [undefined, "huge", "toString"]) assert.equal(storedRowSize(storageWith(value)), "compact", String(value));
  assert.equal(storedRowSize(() => { throw new Error("storage blocked"); }), "compact");
  const warnings = [];
  saveRowSize(() => { throw new Error("storage blocked"); }, "comfortable", (message, error) => warnings.push([message, error.message]));
  assert.deepEqual(warnings, [["Could not save the row size setting", "storage blocked"]]);
});

test("the editor applies the stored row size before its first render", () => {
  const storage = memoryStorage({ "vauta-row-size": "comfortable" });
  const context = {
    localStorage: storage, storedTagLayout, storedCustomLayoutFields, storedRowSize, fieldsForTagLayout: state.fieldsForTagLayout,
    searchableFieldsForTagLayout: state.searchableFieldsForTagLayout, document: { documentElement: { dataset: {} } },
  };
  vm.createContext(context);
  vm.runInContext(sourceSection(source, "const settingsStorage =", "const state = {"), context);
  assert.equal(vm.runInContext("rowSize", context), "comfortable");
  assert.equal(context.document.documentElement.dataset.rowSize, "comfortable");
});

test("the stored tag layout falls back to Spotify for unknown values and unavailable storage", () => {
  const storageWith = value => () => memoryStorage(value === undefined ? {} : { "vauta-tag-layout": value });
  assert.equal(storedTagLayout(storageWith("appleMusic")), "appleMusic");
  assert.equal(storedTagLayout(storageWith("spotify")), "spotify");
  assert.equal(storedTagLayout(storageWith("unknown")), "spotify");
  assert.equal(storedTagLayout(storageWith(undefined)), "spotify");
  assert.equal(storedTagLayout(() => { throw new Error("storage blocked"); }), "spotify");
  assert.equal(storedTagLayout(() => ({ getItem() { throw new Error("read denied"); } })), "spotify");
});

test("saving the tag layout writes the global key and reports a storage failure without throwing", () => {
  const storage = memoryStorage();
  const warnings = [];
  saveTagLayout(() => storage, "appleMusic", (...args) => warnings.push(args));
  assert.equal(storage.values.get("vauta-tag-layout"), "appleMusic");
  assert.deepEqual(warnings, []);
  saveTagLayout(() => { throw new Error("storage blocked"); }, "spotify", (message, error) => warnings.push([message, error.message]));
  saveTagLayout(() => ({ setItem() { throw new Error("quota"); } }), "spotify", (message, error) => warnings.push([message, error.message]));
  assert.deepEqual(warnings, [
    ["Could not save the tag layout setting", "storage blocked"],
    ["Could not save the tag layout setting", "quota"],
  ]);
});

test("choosing a tag layout asks main.js to apply and persist it, and the control starts on the stored layout", () => {
  const h = settingsHarness({ tagLayout: "appleMusic" });
  assert.equal(h.tagLayoutControl.value, "appleMusic");
  h.tagLayoutControl.emit("change", { target: { value: "spotify" } });
  assert.deepEqual(h.log.layouts, [["spotify", { persist: true }]]);
});

test("the Settings button opens the panel, closes the menus, and focuses the panel itself", () => {
  const h = settingsHarness({ storage: memoryStorage({ "vauta-theme": "light" }) });
  assert.equal(h.expanded(), "false");
  assert.equal(h.click().stopped, true);
  assert.equal(h.isOpen(), true);
  assert.equal(h.expanded(), "true");
  assert.deepEqual([h.log.closedFind, h.log.closedTools], [1, 1]);
  assert.equal(h.dom.document.activeElement, null, "focus waits for the next frame");
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.panel, "no control takes focus, so none shows a ring");
});

test("the Settings panel does not open over a dialog", () => {
  const h = settingsHarness();
  h.dom.document.modalOpen = true;
  h.click();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.deepEqual([h.log.closedFind, h.log.closedTools], [0, 0]);
  assert.equal(h.dom.pendingFrames(), 0);
});

test("the Settings button closes the panel and returns focus to Settings", () => {
  const h = settingsHarness();
  h.click();
  h.click();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.action.focusCount, 1);
  assert.equal(h.dom.document.activeElement, h.action);
});

test("toggle opens Settings like its button and closes it with focus returned to Settings", () => {
  const h = settingsHarness();
  h.api.toggle();
  assert.equal(h.isOpen(), true);
  assert.equal(h.expanded(), "true");
  assert.deepEqual([h.log.closedFind, h.log.closedTools], [1, 1]);
  h.api.toggle();
  assert.equal(h.isOpen(), false);
  assert.equal(h.dom.document.activeElement, h.action);

  const blocked = settingsHarness();
  blocked.dom.document.modalOpen = true;
  blocked.api.toggle();
  assert.equal(blocked.isOpen(), false, "the menu shortcut does not open Settings over a dialog");
});

test("the macOS Settings menu item toggles the panel unless startup recovery blocks the editor", () => {
  const section = sourceSection(source, 'void listenWithRetry("settings-requested"', 'void listenWithRetry("formatter-paths-request"');
  for (const [blocked, expected] of [[false, 1], [true, 0]]) {
    let toggles = 0;
    let handler;
    const context = {
      startupRecoveryBlocked: blocked, toggleSettingsPanel: () => { toggles += 1; }, statusError() {},
      listenWithRetry: (name, received) => { assert.equal(name, "settings-requested"); handler = received; return Promise.resolve(); },
    };
    vm.createContext(context);
    vm.runInContext(section, context);
    handler();
    assert.equal(toggles, expected, `startupRecoveryBlocked=${blocked}`);
  }
});

test("closing a Settings panel that is already closed does not take focus", () => {
  const h = settingsHarness();
  h.api.close({ returnFocus: true });
  assert.equal(h.action.focusCount, 0);
  h.api.open();
  h.api.close();
  assert.equal(h.action.focusCount, 0);
  assert.equal(h.expanded(), "false");
});

test("Escape closes the open panel before other handlers see it and returns focus to Settings", () => {
  const h = settingsHarness();
  assert.deepEqual(h.dom.documentCapture("keydown"), [true], "the panel claims Escape in the capture phase");
  const ignored = keyEvent("Escape");
  h.dom.fireDocument("keydown", ignored);
  assert.deepEqual([ignored.prevented, ignored.stopped], [false, false], "a closed panel leaves Escape to others");
  h.click();
  const other = keyEvent("Enter");
  h.dom.fireDocument("keydown", other);
  assert.deepEqual([other.prevented, other.stopped, h.isOpen()], [false, false, true]);
  const escape = keyEvent("Escape");
  h.dom.fireDocument("keydown", escape);
  assert.deepEqual([escape.prevented, escape.stopped], [true, true]);
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.dom.document.activeElement, h.action);
});

test("a press outside the panel closes it, while presses on Settings or inside the panel do not", () => {
  const h = settingsHarness();
  h.click();
  const inside = { insidePanel: true, closest: () => null };
  h.dom.fireDocument("pointerdown", { target: inside });
  assert.equal(h.isOpen(), true);
  h.dom.fireDocument("pointerdown", { target: { closest: selector => (selector === "#settings-action" ? {} : null) } });
  assert.equal(h.isOpen(), true, "the Settings button toggles through its own click");
  h.dom.fireDocument("pointerdown", { target: { closest: () => null } });
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.action.focusCount, 0, "an outside press leaves focus where the user put it");
});

test("focus moving out of the panel closes it unless it goes to Settings or nowhere", () => {
  const h = settingsHarness();
  h.click();
  h.panel.emit("focusout", { relatedTarget: null });
  h.panel.emit("focusout", { relatedTarget: h.action });
  h.panel.emit("focusout", { relatedTarget: { insidePanel: true } });
  assert.equal(h.isOpen(), true);
  h.panel.emit("focusout", { relatedTarget: {} });
  assert.equal(h.isOpen(), false);
  assert.equal(h.action.focusCount, 0);
});

test("the stored theme is checked at startup, with the legacy flag and the Auto fallback", () => {
  const checked = initial => settingsHarness({ storage: memoryStorage(initial) }).checkedTheme();
  assert.equal(checked({ "vauta-theme": "dark" }), "dark");
  assert.equal(checked({ "vauta-theme": "light", "vauta-dark-mode": "true" }), "light");
  assert.equal(checked({ "vauta-dark-mode": "true" }), "dark");
  assert.equal(checked({ "vauta-dark-mode": "false" }), "light");
  assert.equal(checked({ "vauta-theme": "bogus" }), "auto");
  assert.equal(checked({}), "auto");
});

test("unavailable storage starts on Auto and still lets the user change the theme", () => {
  const blocked = {
    getItem() { throw new Error("storage blocked"); },
    setItem() { throw new Error("storage blocked"); },
    removeItem() { throw new Error("storage blocked"); },
  };
  const h = settingsHarness({ storage: blocked });
  assert.equal(h.checkedTheme(), "auto");
  h.themeGroup.emit("change", { target: { name: "theme", value: "dark" } });
  assert.equal(h.isDark(), true, "the theme applies for this session");
  assert.deepEqual(h.log.warnings, [["Could not save the appearance setting", "storage blocked"]]);

  const unreadable = settingsHarness({ storage: memoryStorage() });
  unreadable.env.storage = blocked;
  unreadable.themeGroup.emit("change", { target: { name: "theme", value: "light" } });
  assert.equal(unreadable.isDark(), false);
  assert.equal(unreadable.log.warnings.length, 1);
});

test("choosing a theme applies it, stores it, drops the legacy flag, and pauses transitions for two frames", () => {
  const storage = memoryStorage({ "vauta-dark-mode": "true" });
  const h = settingsHarness({ storage });
  h.themeGroup.emit("change", { target: { name: "theme", value: "dark" } });
  assert.equal(h.isDark(), true);
  assert.equal(h.dom.rootClasses.has("theme-changing"), true);
  assert.equal(storage.values.get("vauta-theme"), "dark");
  assert.equal(storage.values.has("vauta-dark-mode"), false);
  h.dom.stepFrame();
  assert.equal(h.dom.rootClasses.has("theme-changing"), true, "one frame is not enough");
  h.dom.stepFrame();
  assert.equal(h.dom.rootClasses.has("theme-changing"), false);

  h.themeGroup.emit("change", { target: { name: "theme", value: "light" } });
  assert.equal(h.isDark(), false);
  assert.equal(storage.values.get("vauta-theme"), "light");

  h.themeGroup.emit("change", { target: { name: "other", value: "dark" } });
  assert.equal(h.isDark(), false, "changes from other controls in the group are ignored");
  assert.equal(storage.values.get("vauta-theme"), "light");
  assert.deepEqual(h.log.warnings, []);
});

test("Auto follows the system appearance and a fixed theme ignores it", () => {
  const h = settingsHarness({ prefersDark: false });
  h.radios.auto.checked = true;
  h.dom.media.matches = true;
  h.systemChange();
  assert.equal(h.isDark(), true);
  h.dom.media.matches = false;
  h.systemChange();
  assert.equal(h.isDark(), false);

  h.radios.auto.checked = false;
  h.radios.light.checked = true;
  h.dom.media.matches = true;
  h.systemChange();
  assert.equal(h.isDark(), false);
});

test("the title bar takes a chosen theme and keeps it when the system theme changes", async () => {
  const h = settingsHarness();
  assert.deepEqual(h.log.nativeThemes, [], "theme-init.js already set it at startup");
  h.radios.dark.checked = true;
  h.themeGroup.emit("change", { target: { name: "theme", value: "dark" } });
  h.themeGroup.emit("change", { target: { name: "other", value: "light" } });
  assert.deepEqual(h.log.nativeThemes, ["dark"]);
  h.systemChange();
  assert.deepEqual(h.log.nativeThemes, ["dark", "dark"]);
  h.radios.dark.checked = false;
  h.radios.auto.checked = true;
  h.themeGroup.emit("change", { target: { name: "theme", value: "auto" } });
  h.systemChange();
  assert.deepEqual(h.log.nativeThemes, ["dark", "dark", "auto"], "Auto leaves the title bar to the system");

  const failing = settingsHarness({ nativeThemeFails: true });
  failing.themeGroup.emit("change", { target: { name: "theme", value: "dark" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failing.isDark(), true);
  assert.deepEqual(failing.log.warnings, [["Could not apply the theme to the title bar", "no title bar"]]);
});

test("the settings stylesheet marks the chosen theme and suspends transitions while it changes", () => {
  assert.match(stylesheet, /html\.theme-changing \*[\s\S]+?transition:\s*none !important;/);
  // The chosen theme is marked by a raised tile and a heavier label, not by color alone.
  assert.match(stylesheet, /\.theme-segment input:checked \+ span \{[^}]*background:\s*var\(--surface-strong\);[^}]*font-weight:\s*600;[^}]*box-shadow:/);
  assert.match(stylesheet, /\.theme-segment input:focus-visible \+ span \{[^}]*outline:\s*var\(--focus-ring\);/);
});

test("the Settings scroll area leaves room for focus rings at its edges", () => {
  // Focus rings reach 4px outside a control (2px offset + 2px stroke); the
  // scroll container would clip them at the panel's right edge without padding.
  assert.match(stylesheet, /button:focus-visible,[\s\S]*?\{[^}]*outline-offset:\s*2px;/);
  assert.match(stylesheet, /\.settings-content \{[^}]*margin:\s*-4px;[^}]*padding:\s*4px;[^}]*overflow:\s*auto;/);
});

test("Settings exposes a labeled Zoom select with exactly the supported presets", () => {
  assert.match(html, /<div class="settings-copy"><span class="settings-label">Zoom<\/span><\/div>/);
  const select = html.match(/<select id="zoom-level"[^>]*>[\s\S]*?<\/select>/)?.[0];
  assert(select);
  assert.match(select, /aria-label="Zoom"/); assert.match(select, /disabled/);
  const options = [...select.matchAll(/<option value="(\d+)"( selected)?>(\d+)%<\/option>/g)];
  assert.deepEqual(options.map(option=>[Number(option[1]), Number(option[3])]), [80,90,100,110,120,130,140,150].map(value=>[value,value]));
  assert.deepEqual(options.filter(option=>option[2]).map(option=>Number(option[1])),[100]);
});

test("the Settings panel opens under the Settings button and follows it on resize", () => {
  const h = settingsHarness();
  h.click();
  assert.deepEqual([h.panel.style.top, h.panel.style.right], ["47px", "12px"]);
  h.action.rect = { bottom: 36, right: 594 };
  h.dom.window.innerWidth = 600;
  h.dom.fireWindow("resize");
  assert.deepEqual([h.panel.style.top, h.panel.style.right], ["43px", "6px"]);
  h.click();
  h.action.rect = { bottom: 50, right: 500 };
  h.dom.fireWindow("resize");
  assert.equal(h.panel.style.top, "43px", "a closed panel is placed again when it next opens");
});

// A <label for> forwards clicks on the row title to the select, and WebKit then
// draws the keyboard focus ring on it. The selects name themselves with aria-label.
test("Settings row titles do not forward clicks to their selects", () => {
  const panel = html.match(/<div id="settings-panel"[\s\S]*?<section id="find-bar"/)?.[0];
  assert(panel);
  assert.doesNotMatch(panel, /<label[^>]*\bfor=/);
  assert.match(panel, /<select id="zoom-level"[^>]*aria-label="Zoom"/);
  assert.match(panel, /<select id="tag-layout"[^>]*aria-label="Tag layout"/);
});

function functionSource(start, end) { return sourceSection(source, start, end); }

test("layout switching retains invalid active input and restores the selected layout", () => {
  let changed = false;
  const context = { ...state, tagLayout: "appleMusic", customLayout: null, selectionAnchor: null, activeCell: null,
    state: { editing: { trackId: 1, key: "trackNumber" }, selected: state.createCellSelection(state.fieldsForTagLayout("appleMusic")) },
    finishActiveEdit: () => false, tagLayoutControl: { value: "spotify" },
    stopEditing() { assert.fail("Layout switch discarded invalid input"); },
    rebuildGridColumns() { changed = true; } };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function applyTagLayout(", "find.rebuildFieldOptions();\nconst customLayoutDialog"), context);
  context.applyTagLayout("spotify", { persist: true });
  assert.equal(context.tagLayoutControl.value, "appleMusic");
  assert.equal(context.tagLayout, "appleMusic");
  assert.equal(context.state.editing.key, "trackNumber");
  assert.equal(changed, false);
});

test("the pinned column persists under one key, and an unpinned column removes it", () => {
  const storage = memoryStorage();
  assert.equal(storedPinnedColumn(() => storage), null);
  savePinnedColumn(() => storage, "filename");
  assert.equal(storage.getItem("vauta-pinned-column"), "filename");
  assert.equal(storedPinnedColumn(() => storage), "filename");
  savePinnedColumn(() => storage, "title");
  assert.equal(storedPinnedColumn(() => storage), "title");
  savePinnedColumn(() => storage, null);
  assert.equal(storage.getItem("vauta-pinned-column"), null);
  assert.equal(storedPinnedColumn(() => storage), null);
});

test("an unknown stored pinned column is ignored", () => {
  for (const value of ["artist", "TITLE", "", "null", "title,filename"]) {
    assert.equal(storedPinnedColumn(() => memoryStorage({ "vauta-pinned-column": value })), null, value);
  }
});

test("blocked storage leaves nothing pinned and warns when saving", () => {
  const blocked = () => { throw new Error("blocked"); };
  assert.equal(storedPinnedColumn(blocked), null);
  const warnings = [];
  savePinnedColumn(blocked, "title", (...args) => warnings.push(args[0]));
  savePinnedColumn(blocked, null, (...args) => warnings.push(args[0]));
  assert.deepEqual(warnings, ["Could not save the pinned column", "Could not save the pinned column"]);
});
