import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { tagFieldDefinitions } from "../track-state.js";

const [html, source, tokensStylesheet, stylesheet, formatterHtml, formatterSource, formatterStylesheet, labelArtwork] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../tokens.css", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
  readFile(new URL("../formatter.html", import.meta.url), "utf8"),
  readFile(new URL("../formatter.js", import.meta.url), "utf8"),
  readFile(new URL("../formatter.css", import.meta.url), "utf8"),
  readFile(new URL("../src-tauri/icons/signal-label.svg", import.meta.url), "utf8"),
]);

function rootVariables(css, selector = ":root") {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rule = css.match(new RegExp(`${escaped} \\{([\\s\\S]*?)\\}`))?.[1] || "";
  return Object.fromEntries([...rule.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
}

// The main window loads tokens.css before styles.css, so its own declarations come last.
function editorTokens(selector) {
  return Object.assign({}, ...[tokensStylesheet, stylesheet].map(css => rootVariables(css, selector)));
}

// Dark values override light ones, as the cascade does for `:root.dark`. The resolver takes a
// token name, a `var()` reference, or `color-mix(in srgb, …)` of two of them, and returns hex.
function themeTokens(theme) {
  const tokens = theme === "dark" ? { ...editorTokens(":root"), ...editorTokens(":root.dark") } : editorTokens(":root");
  const resolve = value => {
    if (value === undefined) return undefined;
    if (value.startsWith("--")) return resolve(tokens[value]);
    const reference = value.match(/^var\((--[\w-]+)\)$/)?.[1];
    if (reference) return resolve(tokens[reference]);
    const mix = value.match(/^color-mix\(in srgb, (var\(--[\w-]+\)) (\d+)%, (var\(--[\w-]+\))\)$/);
    if (mix) return mixSrgb(resolve(mix[1]), resolve(mix[3]), Number(mix[2]) / 100);
    return value;
  };
  return resolve;
}

// Matches `color-mix(in srgb, …)` for opaque colors, which mixes the sRGB channel values linearly.
function mixSrgb(first, second, share) {
  const channels = color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16));
  const mixed = channels(first).map((value, index) => Math.round(value * share + channels(second)[index] * (1 - share)));
  return `#${mixed.map(value => value.toString(16).padStart(2, "0")).join("")}`;
}

// Reads one property from a rule body, such as `color` from `color: var(--faint);`.
function declaration(body, property) {
  const value = body.match(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`))?.[1];
  assert.ok(value, `Expected a ${property} declaration in: ${body.trim()}`);
  return value.trim();
}

function contrast(foreground, background) {
  const luminance = color => {
    assert.match(color || "", /^#[0-9a-f]{6}$/, `expected a six-digit hex color, received ${color}`);
    const [red, green, blue] = [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16) / 255)
      .map(channel => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return (lighter + 0.05) / (darker + 0.05);
}

// Returns the declarations of the rule whose whole selector list is `selector`.
function rule(css, selector) {
  const bodies = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(match => match[1].trim().replace(/\s+/g, " ") === selector)
    .map(match => match[2]);
  assert.equal(bodies.length, 1, `Expected exactly one rule for ${selector}, found ${bodies.length}`);
  return bodies[0];
}

test("tokens.css defines the shared visual vocabulary for both themes", () => {
  for (const selector of [":root", ":root.dark"]) {
    const tokens = rootVariables(tokensStylesheet, selector);
    for (const token of ["--bg", "--surface", "--surface-strong", "--text", "--muted", "--faint", "--line", "--accent", "--accent-fill", "--accent-fill-hover", "--on-accent", "--selected", "--hover", "--warn", "--warn-text", "--warn-soft", "--danger", "--success"]) {
      assert(tokens[token], `${token} is missing from tokens.css ${selector}`);
    }
  }
  for (const token of ["--radius-control", "--radius-panel", "--radius-dialog"]) {
    assert(rootVariables(tokensStylesheet)[token], `${token} is missing from tokens.css`);
  }
});

test("neither window stylesheet redefines a token that tokens.css defines", () => {
  const shared = Object.keys({ ...rootVariables(tokensStylesheet, ":root"), ...rootVariables(tokensStylesheet, ":root.dark") });
  assert(shared.length > 0, "tokens.css defines no tokens");
  for (const [name, css] of [["styles.css", stylesheet], ["formatter.css", formatterStylesheet]]) {
    const declared = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--[\w-]+)\s*:/g)].map(([, token]) => token));
    for (const token of shared) assert(!declared.has(token), `${name} redefines ${token}; change it in tokens.css`);
  }
});

test("text and filled controls keep readable contrast in both themes", () => {
  for (const theme of ["light", "dark"]) {
    const token = themeTokens(theme);
    for (const [foreground, background] of [
      ["--on-accent", "--accent-fill"],
      ["--on-accent", "--accent-fill-hover"],
      ["--warn-text", "--warn-soft"],
      ["--text", "--find-soft"],
      ["--text", "--find-strong"],
      ["--text", "--selected"],
      ["--accent", "--surface"],
      ["--danger", "--surface-raised"],
      ["--muted", "--surface"],
    ]) {
      const ratio = contrast(token(foreground), token(background));
      assert(ratio >= 4.5, `${foreground} on ${background} is ${ratio.toFixed(2)}:1 in the ${theme} theme`);
    }
  }
});

test("small labels keep AA contrast on the backgrounds they sit on, including hover and focus", () => {
  const menuHighlight = rule(stylesheet, ".toolbar-menu button:hover:not(:disabled), .toolbar-menu button:focus-visible, .cell-context-menu button:hover:not(:disabled), .cell-context-menu button:focus-visible");
  const rowNumber = rule(stylesheet, "td.row-number");
  const rowHover = rule(stylesheet, "tbody tr:hover td:not(.selected)");
  const header = rule(stylesheet, "th");
  const menu = rule(stylesheet, ".toolbar-menu");
  const shortcut = rule(stylesheet, ".toolbar-menu kbd, .cell-context-menu kbd");
  for (const theme of ["light", "dark"]) {
    const resolve = themeTokens(theme);
    for (const [label, foreground, background] of [
      ["row number", declaration(rowNumber, "color"), declaration(rowNumber, "background")],
      ["row number on a hovered row", declaration(rowNumber, "color"), declaration(rowHover, "background")],
      ["header label", declaration(header, "color"), declaration(header, "background")],
      ["shortcut hint", declaration(shortcut, "color"), declaration(menu, "background")],
      ["shortcut hint on a highlighted menu item", declaration(shortcut, "color"), declaration(menuHighlight, "background")],
    ]) {
      const ratio = contrast(resolve(foreground), resolve(background));
      assert(ratio >= 4.5, `${label} is ${ratio.toFixed(2)}:1 in the ${theme} theme`);
    }
  }
});

test("type weights and corner radii stay on the shared scale", () => {
  for (const [name, css] of [["styles.css", stylesheet], ["formatter.css", formatterStylesheet]]) {
    for (const [, weight] of css.matchAll(/font-weight:\s*([^;]+);/g)) {
      assert.match(weight, /^(?:400|600|inherit)$/, `${name} uses font-weight ${weight}`);
    }
    for (const [, radius] of css.matchAll(/border-radius:\s*([^;]+);/g)) {
      // Pills, circles, square cells, and a group that wraps controls are the only exceptions.
      assert.match(radius, /^(?:(?:var\(--radius-(?:control|panel|dialog)\)|0)(?: (?:var\(--radius-(?:control|panel|dialog)\)|0))*|999px|50%|inherit|calc\(var\(--radius-control\) \+ 2px\))$/, `${name} uses border-radius ${radius}`);
    }
  }
  assert.deepEqual(["--radius-control", "--radius-panel", "--radius-dialog"].map(token => rootVariables(tokensStylesheet)[token]), ["6px", "10px", "14px"]);
});

test("the editor shell uses intrinsic rows and fills Save only while edits are unsaved", () => {
  assert.match(stylesheet, /body \{[^}]*display:\s*grid;[^}]*grid-template-rows:\s*auto auto minmax\(0, 1fr\) auto;/);
  assert.match(stylesheet, /\.toolbar \{[^}]*grid-row:\s*1;/);
  assert.match(stylesheet, /\.find-bar \{[^}]*grid-row:\s*2;/);
  assert.doesNotMatch(stylesheet, /\.selection-toolbar \{[^}]*grid-row:/);
  assert.match(stylesheet, /main \{[^}]*grid-row:\s*3;/);
  assert.match(stylesheet, /body > footer \{[^}]*grid-row:\s*4;/);
  assert.doesNotMatch(stylesheet, /body\.find-(?:open|replace-open) main/);
  assert.match(html, /id="open-directory" class="toolbar-open"/);
  assert.match(html, /id="save-all" class="toolbar-save" disabled/);

  // Open and Save are the raised commands. A clean Save looks like Open.
  assert.match(stylesheet, /\.toolbar-open,\s*\.toolbar-save \{[^}]*border-color:\s*var\(--line\);[^}]*background:\s*var\(--surface-strong\);[^}]*box-shadow:/);
  const unsavedSave = rule(stylesheet, ".toolbar-save.has-unsaved-changes:not(:disabled)");
  assert.match(unsavedSave, /background:\s*var\(--accent-fill\);[^}]*color:\s*var\(--on-accent\);/);
  assert.doesNotMatch(stylesheet, /\.toolbar-save:not\(:disabled\) \{/, "Save must not be filled merely because it is enabled");
  // Save and Settings must not move when the state changes.
  assert.match(rule(stylesheet, ".toolbar-save"), /font-weight:\s*600;/);
  assert.doesNotMatch(unsavedSave, /font-weight|padding|border-width|border:\s/);
  assert.match(source, /saveButton\.classList\.toggle\("has-unsaved-changes", changedTracks > 0\)/);
});

test("the remaining toolbar commands are quiet until hovered", () => {
  assert.match(stylesheet, /\.toolbar-remove,\s*\.find-toolbar-main,\s*\.find-toolbar-menu-action,\s*\.tools-toolbar > button,\s*\.history-actions button,\s*\.settings-action \{\s*border-color:\s*transparent;\s*background:\s*transparent;/);
  assert.match(stylesheet, /\.toolbar-remove:hover:not\(:disabled\),[\s\S]+?\.settings-action\[aria-expanded="true"\] \{[^}]*background:\s*var\(--hover\);/);
  assert.doesNotMatch(rule(stylesheet, ".history-actions"), /border|background/, "Undo and Redo must not sit in a bordered group");
  // The selection group stays visible and neutral, so the toolbar never changes shape.
  assert.match(rule(stylesheet, ".selection-toolbar"), /border:\s*1px solid var\(--line\);[^}]*background:\s*var\(--surface-muted\);/);
  assert.doesNotMatch(rule(stylesheet, ".selection-toolbar"), /visibility|opacity|display:\s*none/);
  // Find and its options arrow share one fill while Find is open, as they do on hover.
  assert.match(stylesheet, /\.find-toolbar-main\[aria-expanded="true"\] \+ \.find-toolbar-menu-action,[^{]*\{\s*background:\s*var\(--hover\);/);
});

test("the find result count hangs left of the field so results never move the controls", () => {
  assert.match(html, /id="find-query"[^>]*\/><\/span>\s*<span id="find-results"/);
  assert.match(stylesheet, /\.find-bar \{\s*--find-count-room:\s*112px;[\s\S]*display:\s*grid;[\s\S]*grid-template-columns:\s*minmax\(var\(--find-count-room\), 1fr\) max-content minmax\(42px, 1fr\);/);
  assert.match(stylesheet, /\.find-content \{\s*grid-column:\s*2;/);
  assert.match(stylesheet, /\.find-results \{\s*position:\s*absolute;[^}]*right:\s*calc\(100% \+ 10px\);[^}]*max-width:\s*calc\(var\(--find-count-room\) - 10px\);[^}]*text-overflow:\s*ellipsis;/);
  // Below the native minimum width the count returns after the field with a stable slot.
  assert.match(stylesheet, /@media \(max-width: 759px\) \{[\s\S]*?\.find-bar \{ grid-template-columns: minmax\(0, 1fr\) 30px; column-gap: 12px; \}[\s\S]*?\.find-results \{[^}]*position:\s*static;[^}]*min-width:\s*64px;/);
});

test("the selection count sits outside its group so count changes never move the group", () => {
  assert.match(html, /class="toolbar-center">\s*<span id="selection-count" class="selection-count">0 cells<\/span>\s*<div id="selection-toolbar"[^>]*aria-describedby="selection-count"/);
  assert.match(rule(stylesheet, ".toolbar-center"), /display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\) max-content minmax\(0, 1fr\);/);
  // The group keeps the middle track even when the count is hidden at narrow widths.
  assert.match(rule(stylesheet, ".selection-toolbar"), /grid-column:\s*2;/);
  assert.match(stylesheet, /\.selection-count \{\s*justify-self:\s*end;[^}]*color:\s*var\(--muted\);[^}]*font-variant-numeric:\s*tabular-nums;/);
  assert.match(stylesheet, /@media \(max-width: 650px\) \{[^}]*\}[\s\S]*?\.selection-count \{ display: none; \}/);
});

test("the editor uses artwork-led rows with vertical spreadsheet lines restored", () => {
  assert.match(html, /data-column="row" \/><col data-column="cover_path" \/><col data-column="title"/);
  assert.match(stylesheet, /td \{[^}]*height:\s*44px;/);
  assert.match(stylesheet, /td \{[^}]*border-right:/);
  assert.match(stylesheet, /th \{[^}]*border-right:/);
  const placeholder = rule(stylesheet, ".cover-placeholder");
  assert.match(placeholder, /width:\s*36px;[^}]*height:\s*36px;/);
  assert.doesNotMatch(placeholder, /border:/, "the placeholder is a filled tile, not a dashed box");
});

test("a selected range has one outline with thinner seams between its cells", () => {
  // Engines without :has() keep a complete outline on every selected cell.
  const fallback = stylesheet.slice(0, stylesheet.indexOf("@supports selector(:has(*))"));
  assert.match(rule(fallback, "td.cell.selected"), /background:\s*var\(--selected\);\s*box-shadow:\s*inset 0 0 0 2px var\(--accent\);/);
  const refined = stylesheet.match(/@supports selector\(:has\(\*\)\) \{([\s\S]+?)\n\}\n/)?.[1];
  assert(refined, "the range outline must be gated on :has() support");
  assert.match(refined, /td\.cell\.selected \{[^}]*--edge-top:\s*2px;[^}]*--edge-bottom:\s*2px;[^}]*--edge-left:\s*1px;[^}]*--edge-right:\s*1px;[^}]*border-right-color:\s*var\(--accent\);/);
  // Horizontal neighbours: the 1px grid line between two selected cells is the seam.
  assert.match(refined, /td:has\(\+ td\.cell\.selected:not\(\.artwork-drop-target\)\) \{\s*border-right-color:\s*var\(--accent\);/);
  assert.match(refined, /td\.cell\.selected \+ td\.cell\.selected \{\s*--edge-left:\s*0px;/);
  assert.match(refined, /td\.cell\.selected:has\(\+ td\.cell\.selected\) \{\s*--edge-right:\s*0px;/);
  // An artwork drop target swaps the whole outline for its green treatment.
  assert.match(stylesheet, /td\.cell\[data-key="coverPath"\]\.artwork-drop-target \{\s*border-right-color:\s*color-mix\(in srgb, var\(--line\) 76%, transparent\);/);
  // Vertical neighbours are matched per column, so every field needs both selectors.
  const below = refined.match(/((?:\s*tr:has\(td\.selected\[data-key="\w+"\]\) \+ tr td\.selected\[data-key="\w+"\],?)+) \{\s*--edge-top:\s*0px;/)?.[1] || "";
  const above = refined.match(/((?:\s*tr:has\(\+ tr td\.selected\[data-key="\w+"\]\) td\.selected\[data-key="\w+"\],?)+) \{\s*--edge-bottom:\s*1px;/)?.[1] || "";
  for (const field of Object.keys(tagFieldDefinitions)) {
    assert(below.includes(`tr:has(td.selected[data-key="${field}"]) + tr td.selected[data-key="${field}"]`), `${field} lacks the selector that joins it to the selected cell above`);
    assert(above.includes(`tr:has(+ tr td.selected[data-key="${field}"]) td.selected[data-key="${field}"]`), `${field} lacks the selector that joins it to the selected cell below`);
  }
});

test("find matches are yellow so they cannot be mistaken for unsaved edits", () => {
  for (const selector of [":root", ":root.dark"]) {
    const tokens = editorTokens(selector);
    for (const token of ["--find", "--find-soft", "--find-strong"]) {
      assert(tokens[token], `${token} is missing in ${selector}`);
      assert.notEqual(tokens[token], tokens["--warn"], `${token} must differ from the unsaved color in ${selector}`);
    }
  }
  assert.match(stylesheet, /tbody tr td\.cell\.find-match \{\s*background:\s*var\(--find-soft\);/);
  assert.match(stylesheet, /tbody tr td\.cell\.find-current \{\s*background:\s*var\(--find-strong\);/);
  assert.match(stylesheet, /td\.cell\.find-current::before \{[^}]*border:\s*2px solid var\(--find\);/);
  assert.match(stylesheet, /td\.cell\.selected\.find-current::before \{\s*inset:\s*2px;/);
  // The highlight must come after the row hover rule, which has equal specificity.
  assert(stylesheet.indexOf("tbody tr td.cell.find-match {") > stylesheet.indexOf("tbody tr:hover td:not(.selected) {"));
});

test("placeholders and warnings use symbols instead of text characters", () => {
  const symbols = html.match(/<template id="grid-symbols">([\s\S]+?)<\/template>/)?.[1] || "";
  assert.deepEqual([...symbols.matchAll(/<svg data-symbol="([\w-]+)" viewBox="0 0 24 24" aria-hidden="true">/g)].map(match => match[1]), ["no-artwork", "loading", "warning"]);
  assert.doesNotMatch(source, /♫|placeholderGlyph/);
  assert.match(html, /class="startup-recovery-mark"><svg viewBox="0 0 24 24" aria-hidden="true">/);
  assert.match(formatterHtml, /class="warning-icon"><svg viewBox="0 0 24 24" aria-hidden="true">/);
  assert.match(stylesheet, /\.cover-placeholder\[data-state="loading"\] svg \{\s*animation:\s*cover-loading-spin 0\.9s linear infinite;/);
  // Reduced motion keeps the loading mark as a still frame rather than removing it.
  const reducedMotion = stylesheet.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]+?)\n\}\n/)?.[1] || "";
  assert.match(reducedMotion, /\.cover-placeholder\[data-state="loading"\] svg \{\s*animation:\s*none;/);
  assert.doesNotMatch(reducedMotion, /\.cover-placeholder[^{]*\{[^}]*display:\s*none/);
});

test("the status dot appears only when the latest import has details", () => {
  assert.match(rule(stylesheet, ".status-indicator"), /display:\s*none;/);
  assert.match(stylesheet, /\.status-area:has\(\.status-details:not\(\.hidden\)\) \.status-indicator \{\s*display:\s*block;/);
  assert.match(html, /class="status-indicator" aria-hidden="true"><\/span><span id="status"[\s\S]+?id="import-details" class="status-details hidden"/);
});

test("dialogs share one action row with the confirming action last", () => {
  const actions = id => {
    const dialog = html.match(new RegExp(`<div id="${id}"[\\s\\S]+?</div></div></div>`))?.[0] || "";
    const row = dialog.match(/<div class="modal-actions">([\s\S]+?)<\/div>/)?.[1];
    assert(row, `${id} lacks an action row`);
    return [...row.matchAll(/<button id="([\w-]+)"([^>]*)>/g)].map(([, button, attributes]) => ({ button, attributes }));
  };
  const ids = id => actions(id).map(action => action.button);
  assert.deepEqual(ids("close-modal"), ["close-discard", "close-cancel", "close-save"]);
  assert.deepEqual(ids("remove-modal"), ["confirm-remove", "cancel-remove", "save-and-remove"]);
  assert.deepEqual(ids("replace-undo-modal"), ["confirm-replace-without-undo", "cancel-replace-without-undo"]);
  assert.deepEqual(ids("save-error-modal"), ["save-vauta-values-all", "close-save-errors"]);
  assert.deepEqual(ids("import-details-modal"), ["close-import-details"]);

  // Actions that discard work sit apart at the leading edge and are never the default.
  for (const [dialog, discarding, initial] of [
    ["close-modal", "close-discard", "close-cancel"],
    ["remove-modal", "confirm-remove", "save-and-remove"],
    ["replace-undo-modal", null, "cancel-replace-without-undo"],
    ["save-error-modal", null, "close-save-errors"],
  ]) {
    const row = actions(dialog);
    assert.deepEqual(row.filter(action => /data-initial-focus/.test(action.attributes)).map(action => action.button), [initial], `${dialog} must focus ${initial} first`);
    if (!discarding) continue;
    assert.match(row[0].attributes, /class="modal-action-leading destructive"/);
    assert.equal(row[0].button, discarding);
    assert.doesNotMatch(row[0].attributes, /data-initial-focus|primary/);
  }
  assert.match(stylesheet, /\.modal-actions \{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*justify-content:\s*flex-end;/);
  assert.match(stylesheet, /\.modal-actions \.modal-action-leading \{\s*margin-right:\s*auto;/);
  assert.match(stylesheet, /\.modal-actions \.destructive \{\s*color:\s*var\(--danger\);/);
  assert.match(formatterStylesheet, /\.modal-actions \{[^}]*justify-content:\s*flex-end;/);
});

test("unsaved work remains visible at both cell and session scope", () => {
  assert.match(html, /id="dirty-count" class="dirty-count hidden">0 unsaved<\/span>/);
  assert.match(source, /const changedTracks = dirtyCounter\.countOf\(state\.tracks\)/);
  assert.match(source, /saveLabel\.textContent = "Save all"/);
  assert.match(source, /saveButton\.setAttribute\("aria-label", "Save all"\)/);
  assert.match(source, /dirtyCount\.textContent = `\$\{changedTracks\} unsaved track/);
  assert.match(stylesheet, /td\.cell\.dirty::after \{[^}]*top:\s*0;[^}]*right:\s*0;[^}]*width:\s*0;[^}]*height:\s*0;[^}]*border-top:\s*9px solid var\(--warn\);[^}]*border-left:\s*9px solid transparent;[^}]*pointer-events:\s*none;/);
  assert.doesNotMatch(stylesheet, /td\.cell\.dirty::after[^}]*border-radius:\s*50%/);
  assert.match(rule(stylesheet, ".dirty-count"), /background:\s*var\(--warn-soft\);\s*color:\s*var\(--warn-text\);/);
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
  // The empty screen draws the label from the icon source, without its app-icon tile.
  const emptyMark = html.match(/class="empty-mark">(<svg[\s\S]+?<\/svg>)/)?.[1] || "";
  const geometry = markup => ({
    paths: [...markup.matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map(match => match[1]),
    stops: [...markup.matchAll(/<stop\b[^>]*stop-color="([^"]+)"/g)].map(match => match[1]),
    gradient: markup.match(/<linearGradient\b[^>]*(x1="[^"]+" y1="[^"]+" x2="[^"]+" y2="[^"]+")/)?.[1],
  });
  assert.equal(geometry(labelArtwork).paths.length, 2);
  assert.deepEqual(geometry(emptyMark), geometry(labelArtwork), "the empty-state mark drifted from signal-label.svg");
  assert.match(formatterHtml, /<title>Automatic Filename Formatter<\/title>/);
  for (const css of [stylesheet, formatterStylesheet]) {
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    assert.doesNotMatch(css, /@import|https?:\/\//);
  }
});

test("the formatter reports each file's status as a labelled dot", () => {
  assert.match(formatterSource, /status\.className = `result-status status-\$\{entry\.status\}`;/);
  assert.match(formatterSource, /status\.textContent = formatterStatusLabel\(entry\.status\);/);
  assert.match(formatterStylesheet, /\.result-status::before \{[^}]*border-radius:\s*50%;[^}]*background:\s*var\(--faint\);/);
  assert.match(formatterStylesheet, /\.status-ready::before,\s*\.status-renamed::before \{\s*background:\s*var\(--success\);/);
  assert.match(formatterStylesheet, /\.status-failed::before \{\s*background:\s*var\(--danger\);/);
  assert.doesNotMatch(formatterStylesheet, /text-transform:\s*uppercase/);
});
