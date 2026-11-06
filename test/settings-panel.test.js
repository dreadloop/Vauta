import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { saveTagLayout, storedTagLayout } from "../settings-panel.js";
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
  assert.match(html, /id="settings-panel"[^>]*role="dialog"[^>]*aria-labelledby="settings-title"/);
  assert.match(html, /id="dark-mode"[^>]*role="radiogroup"[^>]*aria-labelledby="dark-mode-label"/);
  assert.match(html, /<input type="radio" name="theme" value="auto"[^>]*><span>Auto<\/span>[\s\S]+?<input type="radio" name="theme" value="light"[^>]*><span>Light<\/span>[\s\S]+?<input type="radio" name="theme" value="dark"[^>]*><span>Dark<\/span>/);
  assert.doesNotMatch(html, /dark-mode-description|Use a dark appearance/);
  const layoutSelect = html.match(/<select id="tag-layout" aria-label="Tag layout">([\s\S]+?)<\/select>/)?.[1];
  assert(layoutSelect);
  assert.deepEqual([...layoutSelect.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g)]
    .map(([, value, label]) => [value, label]), [["spotify", "Spotify"], ["appleMusic", "Apple Music"]]);
  const panelStyles = stylesheet.match(/\.settings-panel \{[^}]*\}/)?.[0] || "";
  assert.match(panelStyles, /position:\s*fixed;/);
  assert.match(panelStyles, /z-index:\s*35;/);
  assert.match(panelStyles, /right:\s*14px;/);
  assert.match(panelStyles, /width:\s*300px;/);
  assert.match(panelStyles, /border-radius:\s*var\(--radius-panel\);/);
  for (const id of ["zoom-level", "tag-layout"]) {
    assert.match(html, new RegExp(`<span class="select-field">\\s*<select id="${id}"[\\s\\S]+?</select>\\s*<svg class="select-chevron"[^>]*aria-hidden="true">`), `${id} must use the shared select field`);
  }
  assert.match(stylesheet, /\.select-field select \{[^}]*appearance:\s*none;/);
  assert.match(html, /id="close-settings"[^>]*aria-label="Close settings"><svg[^>]*aria-hidden="true">/);
});

test("tag layouts default safely and rebuild the active field policy", () => {
  assert.match(source, /let tagLayout = storedTagLayout\(settingsStorage\);\s+let editable = \[\.\.\.fieldsForTagLayout\(tagLayout\)\];\s+let searchable = \[\.\.\.searchableFieldsForTagLayout\(tagLayout\)\]/);
  assert.match(source, /function applyTagLayout\(nextLayout,[\s\S]+?state\.selected = nextSelection[\s\S]+?find\.rebuildFieldOptions\(\);[\s\S]+?rebuildGridColumns\(\)/);
  assert.equal(source.match(/if \(persist\) saveTagLayout\(settingsStorage, tagLayout\);/g)?.length, 2, "both the unchanged and the switched layout paths persist");
  assert.match(source, /installSettingsPanel\(\{\s+document, window, getStorage: settingsStorage,\s+action: settingsAction, panel: settingsPanel, closeButton: \$\("#close-settings"\), themeGroup: darkMode,\s+tagLayoutControl, tagLayout, applyTagLayout, closeFindMenu: find\.closeMenu, closeToolsMenu,/);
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

test("the Settings button opens the panel, closes the menus, and focuses the selected theme", () => {
  const h = settingsHarness({ storage: memoryStorage({ "vauta-theme": "light" }) });
  assert.equal(h.expanded(), "false");
  assert.equal(h.click().stopped, true);
  assert.equal(h.isOpen(), true);
  assert.equal(h.expanded(), "true");
  assert.deepEqual([h.log.closedFind, h.log.closedTools], [1, 1]);
  assert.equal(h.dom.document.activeElement, null, "focus waits for the next frame");
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.radios.light);
});

test("with no theme checked the panel focuses the first theme radio", () => {
  const h = settingsHarness();
  h.radios.auto.checked = false;
  h.click();
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.radios.auto);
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

test("the Settings button and Close button close the panel and return focus to Settings", () => {
  const h = settingsHarness();
  h.click();
  h.click();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.action.focusCount, 1);
  h.click();
  h.closeButton.onclick();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.action.focusCount, 2);
  assert.equal(h.dom.document.activeElement, h.action);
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

test("the settings stylesheet marks the chosen theme and suspends transitions while it changes", () => {
  assert.match(stylesheet, /html\.theme-changing \*[\s\S]+?transition:\s*none !important;/);
  // The chosen theme is marked by a raised tile and a heavier label, not by color alone.
  assert.match(stylesheet, /\.theme-segment input:checked \+ span \{[^}]*background:\s*var\(--surface-strong\);[^}]*font-weight:\s*600;[^}]*box-shadow:/);
  assert.match(stylesheet, /\.theme-segment input:focus-visible \+ span \{[^}]*outline:\s*2px solid var\(--accent\);/);
});

test("Settings exposes a labeled Zoom select with exactly the supported presets", () => {
  assert.match(html, /<label[^>]*for="zoom-level"[^>]*>[\s\S]*?class="settings-label">Zoom<\/span><\/label>/);
  const select = html.match(/<select id="zoom-level"[^>]*>[\s\S]*?<\/select>/)?.[0];
  assert(select);
  assert.match(select, /aria-label="Zoom"/); assert.match(select, /disabled/);
  const options = [...select.matchAll(/<option value="(\d+)"( selected)?>(\d+)%<\/option>/g)];
  assert.deepEqual(options.map(option=>[Number(option[1]), Number(option[3])]), [80,90,100,110,120,130,140,150].map(value=>[value,value]));
  assert.deepEqual(options.filter(option=>option[2]).map(option=>Number(option[1])),[100]);
});

function functionSource(start, end) { return sourceSection(source, start, end); }

test("layout switching retains invalid active input and restores the selected layout", () => {
  let changed = false;
  const context = { ...state, tagLayout: "appleMusic", selectionAnchor: null, activeCell: null,
    state: { editing: { trackId: 1, key: "trackNumber" }, selected: state.createCellSelection(state.fieldsForTagLayout("appleMusic")) },
    finishActiveEdit: () => false, tagLayoutControl: { value: "spotify" },
    stopEditing() { assert.fail("Layout switch discarded invalid input"); },
    rebuildGridColumns() { changed = true; } };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("function applyTagLayout(", "find.rebuildFieldOptions();\nconst { close: closeSettingsPanel }"), context);
  context.applyTagLayout("spotify", { persist: true });
  assert.equal(context.tagLayoutControl.value, "appleMusic");
  assert.equal(context.tagLayout, "appleMusic");
  assert.equal(context.state.editing.key, "trackNumber");
  assert.equal(changed, false);
});
