import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [html, source, stylesheet, formatterHtml, formatterStylesheet] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
  readFile(new URL("../formatter.html", import.meta.url), "utf8"),
  readFile(new URL("../formatter.css", import.meta.url), "utf8"),
]);

function rootVariables(css, selector = ":root") {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rule = css.match(new RegExp(`${escaped} \\{([\\s\\S]*?)\\}`))?.[1] || "";
  return Object.fromEntries([...rule.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
}

test("editor and formatter share the authored light and dark visual vocabulary", () => {
  for (const selector of [":root", ":root.dark"]) {
    const editor = rootVariables(stylesheet, selector);
    const formatter = rootVariables(formatterStylesheet, selector);
    for (const token of ["--bg", "--surface", "--surface-strong", "--text", "--muted", "--line", "--accent", "--selected", "--warn"]) {
      assert.equal(formatter[token], editor[token], `${token} drifted in ${selector}`);
    }
  }
});

test("the editor shell uses intrinsic rows and keeps one clearly emphasized save action", () => {
  assert.match(stylesheet, /body \{[^}]*display:\s*grid;[^}]*grid-template-rows:\s*auto auto minmax\(0, 1fr\) auto;/);
  assert.match(stylesheet, /\.toolbar \{[^}]*grid-row:\s*1;/);
  assert.match(stylesheet, /\.find-bar \{[^}]*grid-row:\s*2;/);
  assert.doesNotMatch(stylesheet, /\.selection-toolbar \{[^}]*grid-row:/);
  assert.match(stylesheet, /main \{[^}]*grid-row:\s*3;/);
  assert.match(stylesheet, /body > footer \{[^}]*grid-row:\s*4;/);
  assert.doesNotMatch(stylesheet, /body\.find-(?:open|replace-open) main/);
  assert.match(html, /id="open-directory" class="toolbar-open"/);
  assert.match(html, /id="save-all" class="toolbar-save" disabled/);
  assert.match(stylesheet, /\.toolbar-save:not\(:disabled\) \{[^}]*background:\s*var\(--accent\);[^}]*color:\s*var\(--on-accent\);/);
  assert.match(stylesheet, /\.history-actions \{[^}]*border:\s*1px solid var\(--line\);[^}]*background:\s*var\(--surface-muted\);/);
});

test("the editor uses artwork-led rows with vertical spreadsheet lines restored", () => {
  assert.match(html, /data-column="row" \/><col data-column="cover_path" \/><col data-column="title"/);
  assert.match(stylesheet, /td \{[^}]*height:\s*44px;/);
  assert.match(stylesheet, /td \{[^}]*border-right:/);
  assert.match(stylesheet, /th \{[^}]*border-right:/);
  assert.match(stylesheet, /\.cover-placeholder \{[^}]*width:\s*36px;[^}]*border:\s*1px dashed/);
});

test("unsaved work remains visible at both cell and session scope", () => {
  assert.match(html, /id="dirty-count" class="dirty-count hidden">0 unsaved<\/span>/);
  assert.match(source, /const changedTracks = dirtyCounter\.countOf\(state\.tracks\)/);
  assert.match(source, /saveLabel\.textContent = "Save all"/);
  assert.match(source, /saveButton\.setAttribute\("aria-label", "Save all"\)/);
  assert.match(source, /dirtyCount\.textContent = `\$\{changedTracks\} unsaved track/);
  assert.match(stylesheet, /td\.cell\.dirty::after \{[^}]*top:\s*0;[^}]*right:\s*0;[^}]*width:\s*0;[^}]*height:\s*0;[^}]*border-top:\s*9px solid var\(--warn\);[^}]*border-left:\s*9px solid transparent;[^}]*pointer-events:\s*none;/);
  assert.doesNotMatch(stylesheet, /td\.cell\.dirty::after[^}]*border-radius:\s*50%/);
});

test("every track-mutation choke point invalidates the cached dirty count", () => {
  const applyAction = source.match(/function applyAction\(action, forward\) \{[\s\S]+?\n\}/)?.[0];
  const removeRows = source.match(/function removeRowsUnchecked\(rows\) \{[\s\S]+?\n\}/)?.[0];
  const appendTracks = source.match(/function appendTracks\(incoming\) \{[\s\S]+?\n\}/)?.[0];
  const saveAll = source.match(/async function saveAll\([\s\S]+?\n\}/)?.[0];
  const renameListener = source.match(/listenWithRetry\("filename-rename-finished", event => \{[\s\S]+?\n\}\);/)?.[0];

  assert(applyAction, "applyAction was not found");
  assert(removeRows, "removeRowsUnchecked was not found");
  assert(appendTracks, "appendTracks was not found");
  assert(saveAll, "saveAll was not found");
  assert(renameListener, "filename-rename-finished listener was not found");

  assert.match(applyAction, /dirtyCounter\.bump\(\)/, "applyAction must invalidate the dirty count");
  assert.match(applyAction, /applyTrackChange\(track, change, forward\)/, "patches must route through applyAction");
  assert.match(removeRows, /applyAction\(action, true\)/, "removals must route through applyAction");

  assert.match(appendTracks, /trackStructureVersion \+= 1;\s+dirtyCounter\.bump\(\)/, "non-sorted imports must invalidate the dirty count");
  assert.match(appendTracks, /rebuildTrackIndexes\(\{ trackPaths: false \}\);\s+dirtyCounter\.bump\(\)/, "sorted imports must invalidate the dirty count");

  assert.match(saveAll, /if \(result\.successful\.length\) dirtyCounter\.bump\(\)/, "save success must invalidate the dirty count");
  assert.match(renameListener, /if \(updated\.length\) \{\s+state\.trackPaths = new Set\(state\.tracks\.map\(track => trackFileIdentity\(track\)\)\);\s+dirtyCounter\.bump\(\)/, "filename renames must invalidate the dirty count");
});

test("both workflows retain visible identity and accessible reduced-motion treatment", () => {
  assert.match(html, /class="empty-mark"[\s\S]+?src="\.\/app-icon-large\.png"/);
  assert.match(formatterHtml, /class="page-brand"[\s\S]+?src="\.\/app-icon-large\.png"[\s\S]+?Automatic Filename Formatter/);
  for (const css of [stylesheet, formatterStylesheet]) {
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    assert.doesNotMatch(css, /@import|https?:\/\//);
  }
});
