import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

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

test("tag layouts default safely, persist globally, and rebuild the active field policy", () => {
  assert.match(source, /const TAG_LAYOUT_STORAGE_KEY = "vauta-tag-layout"/);
  assert.match(source, /let tagLayout = storedTagLayout\(\);\s+let editable = \[\.\.\.fieldsForTagLayout\(tagLayout\)\];\s+let searchable = \[\.\.\.searchableFieldsForTagLayout\(tagLayout\)\]/);
  assert.match(source, /function applyTagLayout\(nextLayout,[\s\S]+?state\.selected = nextSelection[\s\S]+?rebuildFindFieldOptions\(\);[\s\S]+?rebuildGridColumns\(\)/);
  assert.match(source, /localStorage\.setItem\(TAG_LAYOUT_STORAGE_KEY, tagLayout\)/);
  assert.match(source, /tagLayoutControl\.addEventListener\("change", event => applyTagLayout\(event\.target\.value, \{ persist: true \}\)\)/);
});

test("settings interaction manages focus, dismissal, and the existing theme contract", () => {
  assert.match(source, /function openSettingsPanel\(\)[\s\S]+?settingsPanel\.classList\.remove\("hidden"\)[\s\S]+?settingsAction\.setAttribute\("aria-expanded", "true"\)[\s\S]+?darkMode\.querySelector\("input:checked"\)[\s\S]+?\.focus\(\)/);
  assert.match(source, /function closeSettingsPanel\([\s\S]+?settingsPanel\.classList\.add\("hidden"\)[\s\S]+?settingsAction\.setAttribute\("aria-expanded", "false"\)[\s\S]+?settingsAction\.focus\(\)/);
  assert.match(source, /event\.key !== "Escape" \|\| settingsPanel\.classList\.contains\("hidden"\)[\s\S]+?closeSettingsPanel\(\{ returnFocus: true \}\)/);
  assert.match(source, /!event\.target\.closest\("#settings-action"\) && !settingsPanel\.contains\(event\.target\)[\s\S]+?closeSettingsPanel\(\)/);
  assert.match(source, /settingsPanel\.addEventListener\("focusout", event => \{[\s\S]+?const nextFocus = event\.relatedTarget;[\s\S]+?if \(nextFocus && !settingsPanel\.contains\(nextFocus\) && nextFocus !== settingsAction\) closeSettingsPanel\(\)/);
  assert.match(source, /classList\.add\("theme-changing"\)[\s\S]+?applyTheme\(event\.target\.value\)[\s\S]+?classList\.remove\("theme-changing"\)/);
  assert.match(source, /localStorage\.setItem\("vauta-theme", event\.target\.value\)[\s\S]+?localStorage\.removeItem\("vauta-dark-mode"\)/);
  assert.match(source, /matchMedia\("\(prefers-color-scheme: dark\)"\)[\s\S]+?addEventListener\("change", \(\) => \{[\s\S]+?applyTheme\("auto"\)/);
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
  vm.runInContext(functionSource("function applyTagLayout(", "tagLayoutControl.addEventListener"), context);
  context.applyTagLayout("spotify", { persist: true });
  assert.equal(context.tagLayoutControl.value, "appleMusic");
  assert.equal(context.tagLayout, "appleMusic");
  assert.equal(context.state.editing.key, "trackNumber");
  assert.equal(changed, false);
});
