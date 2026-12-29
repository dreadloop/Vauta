import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as trackState from "../track-state.js";
import { tagFieldDefinitions } from "../track-state.js";
import { declared, declaredPixels, parseRules } from "./helpers/css.js";
import { createFormatterHarness } from "./helpers/formatter.js";
import { runMainSlices } from "./helpers/main-slices.js";
import { sourceSection } from "./helpers/source-section.js";
import vm from "node:vm";

const [html, source, tokensStylesheet, stylesheet, formatterHtml, formatterStylesheet, labelArtwork] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../main.js", import.meta.url), "utf8"),
  readFile(new URL("../tokens.css", import.meta.url), "utf8"),
  readFile(new URL("../styles.css", import.meta.url), "utf8"),
  readFile(new URL("../formatter.html", import.meta.url), "utf8"),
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
    for (const token of ["--bg", "--surface", "--surface-strong", "--text", "--muted", "--faint", "--line", "--accent", "--accent-fill", "--accent-fill-hover", "--on-accent", "--selected", "--hover", "--warn", "--warn-text", "--warn-soft", "--unsaved", "--unsaved-text", "--unsaved-soft", "--danger", "--success"]) {
      assert(tokens[token], `${token} is missing from tokens.css ${selector}`);
    }
  }
  for (const token of ["--radius-control", "--radius-panel", "--radius-dialog"]) {
    assert(rootVariables(tokensStylesheet)[token], `${token} is missing from tokens.css`);
  }
});

test("tokens.css defines the spacing, type, control, and motion scales", () => {
  const tokens = rootVariables(tokensStylesheet);
  assert.deepEqual([2, 4, 6, 8, 12, 16, 20, 24, 32].map(step => tokens[`--space-${step}`]), ["2px", "4px", "6px", "8px", "12px", "16px", "20px", "24px", "32px"]);
  assert.deepEqual(["caption", "small", "body", "title", "display"].map(size => tokens[`--text-${size}`]), ["11px", "12px", "13px", "15px", "20px"]);
  for (const token of ["--font-ui", "--font-mono", "--control-height", "--control-height-compact", "--control-padding", "--icon-size", "--icon-size-small", "--icon-stroke", "--disabled-opacity", "--focus-ring", "--motion-fast", "--motion-base", "--shadow-control"]) {
    assert(tokens[token], `${token} is missing from tokens.css`);
  }
});

test("window stylesheets take type sizes, focus rings, and durations from the tokens", () => {
  for (const [name, css] of [["styles.css", stylesheet], ["formatter.css", formatterStylesheet]]) {
    for (const [, size] of css.matchAll(/font-size:\s*([^;]+);/g)) assert.match(size, /^(?:var\(--text-(?:caption|small|body|title|display)\)|0)$/, `${name} uses font-size ${size}`);
    for (const [, outline] of css.matchAll(/[\s;{]outline:\s*([^;]+);/g)) assert.match(outline, /^(?:var\(--focus-ring\)|none)$/, `${name} uses outline ${outline}`);
    for (const [, transition] of css.matchAll(/transition:\s*([^;]+);/g)) assert.doesNotMatch(transition, /\d(?:ms|s)\b/, `${name} uses a literal duration in ${transition}`);
    for (const [, family] of css.matchAll(/font-family:\s*([^;]+);/g)) assert.match(family, /^(?:var\(--font-(?:ui|mono)\)|inherit)$/, `${name} uses font-family ${family}`);
  }
});

test("Reduce Motion turns transitions off instead of shortening them", () => {
  // With only a duration set, every property on every element transitions, so
  // menus open where their field used to be and layout settles a frame late.
  for (const [name, css] of [["styles.css", stylesheet], ["formatter.css", formatterStylesheet]]) {
    const start = css.indexOf("@media (prefers-reduced-motion: reduce)");
    assert(start >= 0, `${name} has no Reduce Motion rules`);
    const rule = css.slice(start, css.indexOf("}", start));
    assert.match(rule, /\*::after\s*\{[^}]*[\s;]transition: none !important;/, name);
    assert.doesNotMatch(rule, /transition-duration:/, name);
  }
});

test("the two windows declare their shared controls and dialog parts identically", () => {
  const declarations = (css, selector) => {
    const rules = parseRules(css).filter(each => each.selectors.includes(selector));
    assert(rules.length > 0, `${selector} is missing`);
    return Object.fromEntries([...rules[0].declarations].sort(([left], [right]) => left.localeCompare(right)));
  };
  for (const selector of ["button", "button:hover:not(:disabled)", "button:active:not(:disabled)", "button:disabled", "button.primary", "button.primary:hover:not(:disabled)", "button.primary:disabled", ".modal-card h2", ".modal-card p", ".modal-actions", ".modal-actions button"]) {
    assert.deepEqual(declarations(formatterStylesheet, selector), declarations(stylesheet, selector), selector);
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
      ["--unsaved-text", "--unsaved-soft"],
      ["--text", "--find-faint"],
      ["--text", "--find-soft"],
      ["--text", "--find-strong"],
      ["--text", "--find-mark"],
      ["--text", "--find-mark-current"],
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

test("the Graphite palette keeps neutral grays and a visible selection in both themes", () => {
  const channels = color => [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16));
  for (const theme of ["light", "dark"]) {
    const token = themeTokens(theme);
    // Surfaces, text, and lines are pure grays, so cover art carries the color.
    for (const name of ["--bg", "--surface", "--surface-strong", "--surface-muted", "--surface-raised", "--text", "--muted", "--faint", "--line", "--line-strong"]) {
      const [red, green, blue] = channels(token(name));
      assert(red === green && green === blue, `${name} is ${token(name)} in the ${theme} theme, not a neutral gray`);
    }
    // Muted and faint text are separate steps, and faint is the lighter one.
    assert(contrast(token("--muted"), token("--faint")) >= 1.2, `--muted and --faint look the same in the ${theme} theme`);
    // The selection fill stands apart from the grid even without its outline,
    // including the gray fill shown while another window is in front.
    const inactive = rootVariables(tokensStylesheet, theme === "dark" ? ":root.dark.window-inactive" : ":root.window-inactive");
    for (const [label, fill] of [["active", token("--selected")], ["inactive", inactive["--selected"]]]) {
      const ratio = contrast(fill, token("--surface"));
      assert(ratio >= 1.2, `the ${label} selection fill is ${ratio.toFixed(2)}:1 against the surface in the ${theme} theme`);
    }
  }
});

test("unsaved edits and warnings use separate colors", () => {
  // Unsaved edits are routine, so they keep their own amber; load and recovery warnings take the warning tokens.
  // The cell corner and the count badge are checked with the other unsaved-work rules.
  assert.equal(declared(stylesheet, "td.row-number.row-dirty", "box-shadow").split(/,\s*(?=inset)/)[0], "inset 3px 0 0 var(--unsaved)", "the unsaved bar stays unbroken");
  assert(declared(stylesheet, "td.row-number.row-dirty", "box-shadow").endsWith(declared(stylesheet, "td", "box-shadow")), "an unsaved row keeps its grid line");
  assert.equal(declared(stylesheet, ".load-error td.row-number", "background"), "var(--warn-soft)");
  assert.equal(declared(stylesheet, ".status-indicator", "background"), "var(--warn)");
  for (const theme of ["light", "dark"]) {
    const token = themeTokens(theme);
    for (const name of ["", "-text", "-soft"]) {
      assert.notEqual(token(`--warn${name}`), token(`--unsaved${name}`), `--warn${name} and --unsaved${name} match in the ${theme} theme`);
    }
  }
});

test("the save card stays invisible until main.js reveals it, and only its opacity animates", () => {
  const hidden = rule(stylesheet, "#progress-modal:not(.revealed)");
  assert.equal(declaration(hidden, "opacity"), "0");
  assert.equal(declaration(hidden, "background"), "transparent");
  assert.equal(declaration(hidden, "backdrop-filter"), "none");
  assert.equal(declared(stylesheet, "#progress-modal", "transition"), "opacity var(--motion-base) ease-out");
  assert.equal(declared(stylesheet, "#progress-modal", "cursor"), "progress");
});

test("a disabled link button is dimmed only by the shared disabled opacity", () => {
  assert.equal(declared(formatterStylesheet, ".link-button:disabled", "color"), declared(formatterStylesheet, "button", "color"));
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
      // A highlighted item takes the accent fill, and its shortcut inherits the label color.
      ["shortcut hint on a highlighted menu item", declaration(menuHighlight, "color"), declaration(menuHighlight, "background")],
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
      assert.match(radius, /^(?:(?:var\(--radius-(?:text|control|panel|dialog)\)|0)(?: (?:var\(--radius-(?:text|control|panel|dialog)\)|0))*|999px|50%|inherit|calc\(var\(--radius-control\) \+ 2px\))$/, `${name} uses border-radius ${radius}`);
    }
  }
  assert.deepEqual(["--radius-text", "--radius-control", "--radius-panel", "--radius-dialog"].map(token => rootVariables(tokensStylesheet)[token]), ["2px", "6px", "10px", "14px"]);
});

test("Open and Save are the raised commands, and Save fills only while edits are unsaved", () => {
  assert.match(html, /id="open-directory" class="toolbar-open"/);
  assert.match(html, /id="save-all" class="toolbar-save" disabled/);

  // Open and Save are the raised commands. A clean Save looks like Open.
  for (const selector of [".toolbar-open", ".toolbar-save"]) {
    assert.equal(declared(stylesheet, selector, "border-color"), "var(--line)", selector);
    assert.equal(declared(stylesheet, selector, "background"), "var(--surface-strong)", selector);
    assert(declared(stylesheet, selector, "box-shadow"), `${selector} must keep its raised shadow`);
  }
  const unsavedSelector = ".toolbar-save.has-unsaved-changes:not(:disabled)";
  const unsavedSave = rule(stylesheet, unsavedSelector);
  assert.equal(declared(stylesheet, unsavedSelector, "background"), "var(--accent-fill)");
  assert.equal(declared(stylesheet, unsavedSelector, "color"), "var(--on-accent)");
  assert.doesNotMatch(stylesheet, /\.toolbar-save:not\(:disabled\) \{/, "Save must not be filled merely because it is enabled");
  for (const theme of ["light", "dark"]) {
    const resolve = themeTokens(theme);
    const ratio = contrast(resolve(declared(stylesheet, unsavedSelector, "color")), resolve(declared(stylesheet, unsavedSelector, "background")));
    assert(ratio >= 4.5, `unsaved Save is ${ratio.toFixed(2)}:1 in the ${theme} theme`);
  }
  // Save and Settings must not move when the state changes.
  assert.equal(declared(stylesheet, ".toolbar-save", "font-weight"), "600");
  assert.doesNotMatch(unsavedSave, /font-weight|padding|border-width|border:\s/);
});
test("the remaining toolbar commands are quiet until hovered", () => {
  const quiet = [".toolbar-remove", ".find-toolbar-main", ".find-toolbar-menu-action", ".tools-toolbar > button", ".history-actions button", ".settings-action"];
  for (const selector of quiet) {
    assert.equal(declared(stylesheet, selector, "border-color"), "transparent", `${selector} at rest`);
    assert.equal(declared(stylesheet, selector, "background"), "transparent", `${selector} at rest`);
    assert.equal(declared(stylesheet, `${selector}:hover:not(:disabled)`, "background"), "var(--hover)", `${selector} on hover`);
  }
  for (const selector of [".find-toolbar-main", ".find-toolbar-menu-action", ".tools-toolbar > button", ".settings-action"]) {
    assert.equal(declared(stylesheet, `${selector}[aria-expanded="true"]`, "background"), "var(--hover)", `${selector} while its menu is open`);
  }
  assert.doesNotMatch(rule(stylesheet, ".history-actions"), /border|background/, "Undo and Redo must not sit in a bordered group");
  // The selection group stays visible and neutral, so the toolbar never changes shape.
  assert.equal(declared(stylesheet, ".selection-toolbar", "border"), "1px solid var(--line)");
  assert.equal(declared(stylesheet, ".selection-toolbar", "background"), "var(--surface-muted)");
  assert.doesNotMatch(rule(stylesheet, ".selection-toolbar"), /visibility|opacity|display:\s*none/);
  // Find and its options arrow share one fill while Find is open, as they do on hover.
  assert.equal(declared(stylesheet, '.find-toolbar-main[aria-expanded="true"] + .find-toolbar-menu-action', "background"), "var(--hover)");
});
test("below the native minimum width every Find control stays on one centered row", () => {
  // Zooming in shrinks the CSS width below the native minimum. e2e/zoom.e2e.js checks the row
  // at 150% zoom; at wider widths find.e2e.js and e2e/toolbar.e2e.js measure the hanging count.
  const narrow = stylesheet.slice(stylesheet.indexOf("@media (max-width: 759px)"));
  assert.match(narrow, /\.find-bar \{ grid-template-columns: 30px minmax\(0, 1fr\) 30px;/, "equal side tracks keep the row centered beside Close");
  assert.match(narrow, /\.find-results \{[^}]*position:\s*static;[^}]*min-width:\s*56px;/, "the count follows the field in a stable slot");
  assert.doesNotMatch(stylesheet, /\.find-row \{ flex-wrap: wrap; \}/);
});
test("the selection count sits in the status bar and still describes the selection group", () => {
  assert.match(html, /id="selection-toolbar"[^>]*aria-describedby="selection-count"/);
  // The two list counts sit together; the unsaved badge takes the corner below Save all.
  assert.match(html, /<footer>[\s\S]*?class="footer-meta"><span id="selection-count" class="selection-count hidden"><\/span><span id="track-count">[^<]*<\/span><span id="dirty-count"/);
  assert.doesNotMatch(html.slice(html.indexOf('<header id="app-toolbar"'), html.indexOf("</header>")), /id="selection-count"/);
});
test("row and header heights match the constants that virtual scrolling uses", () => {
  // Each row size's height and cover tile in styles.css match rowSizes, which virtual scrolling reads.
  assert.match(source, /let rowHeight = rowSizes\[rowSize\]\.rowHeight;/);
  const sizeTokens = { compact: rootVariables(stylesheet, ":root"), comfortable: rootVariables(stylesheet, ':root[data-row-size="comfortable"]') };
  assert.deepEqual(Object.keys(trackState.rowSizes), Object.keys(sizeTokens));
  for (const [name, { rowHeight, coverSize }] of Object.entries(trackState.rowSizes)) {
    assert.equal(sizeTokens[name]["--row-height"], `${rowHeight}px`, name);
    assert.equal(sizeTokens[name]["--cover-size"], `${coverSize}px`, name);
    assert.equal((rowHeight - coverSize) / 2, 4, `${name} keeps 4 px around the cover tile`);
  }
  assert.equal(declared(stylesheet, "td", "height"), "var(--row-height)");
  assert.equal(declared(stylesheet, ".cell .cell-editor", "height"), "var(--row-height)");
  for (const selector of [".cover", ".cover-placeholder"]) {
    assert.equal(declared(stylesheet, selector, "width"), "var(--cover-size)", selector);
    assert.equal(declared(stylesheet, selector, "height"), "var(--cover-size)", selector);
  }
  const [, headerHeight] = source.match(/const HEADER_HEIGHT = (\d+);/) || [];
  assert(headerHeight, "main.js must define HEADER_HEIGHT");
  assert.equal(declaredPixels(stylesheet, "th", "height"), Number(headerHeight));
  // Vertical spreadsheet lines are restored.
  for (const selector of ["td", "th"]) assert(declared(stylesheet, selector, "border-right"), `${selector} must draw a vertical line`);
  // The loading and empty placeholder fills the same tile as a loaded cover; both use --cover-size above.
  assert.equal(declared(stylesheet, ".cover-placeholder", "border"), undefined, "the placeholder is a filled tile, not a dashed box");
});
test("a selected range has one outline with thinner seams between its cells", () => {
  const selected = rule(stylesheet, "td.cell.selected");
  assert.match(selected, /--edge-top:\s*2px;\s*--edge-bottom:\s*2px;\s*--edge-left:\s*1px;\s*--edge-right:\s*1px;/);
  assert.match(selected, /border-right-color:\s*var\(--selection-edge\);\s*background:\s*var\(--selected\);/);
  // The grid line before a selected cell completes its left edge or the seam between two cells.
  assert.equal(declared(stylesheet, "td.before-selected", "border-right-color"), "var(--selection-edge)");
  for (const [join, edge, width] of [["left", "left", "0px"], ["right", "right", "0px"], ["above", "top", "0px"], ["below", "bottom", "1px"]]) {
    assert.equal(declared(stylesheet, `td.cell.selected.joins-${join}`, `--edge-${edge}`), width, `joins-${join}`);
  }
  // An artwork drop target swaps the whole outline for its green treatment.
  assert.match(stylesheet, /td\.cell\[data-key="coverPath"\]\.artwork-drop-target \{\s*border-right-color:\s*color-mix\(in srgb, var\(--line\) 76%, transparent\);/);
  // :has() made every re-render of a large selection take about 200 ms, so the joins are classes.
  assert.doesNotMatch(stylesheet.replace(/\/\*[\s\S]*?\*\//g, ""), /\b(?:td|tr)\b[^{}]*:has\(|:has\([^{}]*\b(?:td|tr)\b/);
});

test("main.js marks which selected cells join their neighbours", () => {
  const cell = (...names) => { const classes = new Set(names); return { classes, classList: { contains: name => classes.has(name), toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } } }; };
  const row = (...cells) => ({ dataset: { trackId: "1" }, cells: [cell("row-number"), ...cells] });
  const rows = [
    { dataset: {}, cells: [cell()] },
    row(cell("selected"), cell("selected"), cell()),
    row(cell("selected"), cell(), cell("selected", "artwork-drop-target")),
    { dataset: {}, cells: [cell()] },
  ];
  const context = { body: { children: rows } };
  runMainSlices(context, ["// Selected neighbours share a thin seam", "function forEachRenderedCell("]);
  context.refreshSelectionJoins();
  const joins = rows.slice(1, 3).map(each => [...each.cells].map(({ classes }) => [...classes].filter(name => /^(joins-|before-|row-selected)/.test(name)).sort().join(" ")));
  assert.deepEqual(joins, [
    ["before-selected row-selected", "before-selected joins-below joins-right", "joins-left", ""],
    ["before-selected row-selected", "joins-above", "", ""],
  ]);
});

test("find matches are yellow so they cannot be mistaken for unsaved edits", () => {
  for (const selector of [":root", ":root.dark"]) {
    const tokens = editorTokens(selector);
    for (const token of ["--find", "--find-faint", "--find-soft", "--find-strong", "--find-mark", "--find-mark-current"]) {
      assert(tokens[token], `${token} is missing in ${selector}`);
      assert.notEqual(tokens[token], tokens["--warn"], `${token} must differ from the unsaved color in ${selector}`);
    }
  }
  // A text match fills its cell faintly and marks the text; an empty-field match has only the fill.
  assert.match(stylesheet, /tbody tr td\.cell\.find-match \{\s*background:\s*var\(--find-faint\);/);
  assert.match(stylesheet, /tbody tr td\.cell\.find-current \{\s*background:\s*var\(--find-soft\);/);
  assert.match(stylesheet, /\.find-empty-fields tbody tr td\.cell\.find-match \{\s*background-color:\s*var\(--find-soft\);/);
  assert.match(stylesheet, /\.find-empty-fields tbody tr td\.cell\.find-current \{\s*background-color:\s*var\(--find-strong\);/);
  assert.match(stylesheet, /td\.cell mark\.find-text \{[^}]*background:\s*var\(--find-mark\);[^}]*color:\s*inherit;/);
  assert.match(stylesheet, /td\.cell\.find-current mark\.find-text \{\s*background:\s*var\(--find-mark-current\);/);
  // The mark must stand out from the faint cell fill it sits on.
  for (const selector of [":root", ":root.dark"]) {
    const tokens = editorTokens(selector);
    assert.notEqual(tokens["--find-mark"], tokens["--find-faint"], selector);
  }
  assert.match(stylesheet, /td\.cell\.find-current::before \{[^}]*border:\s*2px solid var\(--find\);/);
  assert.match(stylesheet, /td\.cell\.selected\.find-current::before \{\s*inset:\s*2px;/);
  // The highlight must come after the row hover rule, which has equal specificity.
  assert(stylesheet.indexOf("tbody tr td.cell.find-match {") > stylesheet.indexOf("tbody tr:hover td:not(.selected) {"));
});

test("placeholders and warnings use symbols instead of text characters", () => {
  const symbols = html.match(/<template id="grid-symbols">([\s\S]+?)<\/template>/)?.[1] || "";
  assert.deepEqual([...symbols.matchAll(/<svg data-symbol="([\w-]+)"[^>]*aria-hidden="true">/g)].map(match => match[1]), ["no-artwork", "loading", "warning"]);
  assert.doesNotMatch(source, /♫|placeholderGlyph/);
  assert.match(html, /class="startup-recovery-mark"><svg[^>]*aria-hidden="true">/);
  assert.match(formatterHtml, /class="warning-icon"><svg[^>]*aria-hidden="true">/);
  const beforeReducedMotion = stylesheet.slice(0, stylesheet.indexOf("@media (prefers-reduced-motion: reduce)"));
  const loading = declared(beforeReducedMotion, '.cover-placeholder[data-state="loading"] svg', "animation") || "";
  assert.match(loading, /^cover-loading-spin\b/);
  assert.match(stylesheet, /@keyframes cover-loading-spin\b/, "the loading animation needs its keyframes");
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
    ["close-modal", "close-discard", "close-save"],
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
  // The count text, the Save fill, and the labels are run by test/dirty-state-controls.test.js.
  assert.match(html, /id="dirty-count" class="dirty-count hidden">0 unsaved<\/span>/);
  assert.match(declared(stylesheet, "td.cell.dirty::after", "border-top") || "", /var\(--unsaved\)$/, "a dirty cell carries an unsaved corner");
  assert.equal(declared(stylesheet, "td.cell.dirty::after", "pointer-events"), "none");
  assert.equal(declared(stylesheet, "td.cell.dirty::after", "border-radius"), undefined, "the dirty marker is a corner, not a dot");
  assert.equal(declared(stylesheet, ".dirty-count", "background"), "var(--unsaved-soft)");
  assert.equal(declared(stylesheet, ".dirty-count", "color"), "var(--unsaved-text)");
});
test("both workflows retain visible identity and accessible reduced-motion treatment", () => {
  // The empty screen draws the label from the icon source, without its app-icon tile.
  const emptyMark = html.match(/class="empty-mark">(<svg[\s\S]+?<\/svg>)/)?.[1] || "";
  const geometry = markup => ({
    viewBox: markup.match(/<svg\b[^>]*\sviewBox="([^"]+)"/)?.[1],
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

test("the formatter reports each file's status as a labelled dot", async () => {
  const entry = status => ({ sourcePath: `/fixture/${status}.mp3`, currentFilename: `${status}.mp3`, proposedFilename: `${status} new.mp3`, status, reason: status === "failed" ? "Could not read tags" : "" });
  const entries = ["ready", "unchanged", "failed"].map(entry);
  const ui = createFormatterHarness((command, args) => {
    if (command === "collect_filename_sources") return { entries: entries.map(item => ({ ...item, proposedFilename: null, status: "pending", reason: null })), limitReached: false };
    if (command === "plan_filename_renames") return { planId: "plan", entries: args.paths.map(path => entries.find(item => item.sourcePath === path)), readyCount: 1, unchangedCount: 1, failedCount: 1, limitReached: false };
    throw new Error(`Unexpected command: ${command}`);
  });
  ui.add(entries.map(item => item.sourcePath));
  await ui.drain();
  assert.deepEqual(ui.$("#result-rows").children.map(row => [row.children[0].className, row.children[0].textContent]), [
    ["result-status status-ready", "Ready"],
    ["result-status status-unchanged", "Unchanged"],
    ["result-status status-failed", "Problem"],
  ]);
  assert.equal(declared(formatterStylesheet, ".result-status::before", "border-radius"), "50%");
  assert.equal(declared(formatterStylesheet, ".result-status::before", "background"), "var(--faint)");
  assert.equal(declared(formatterStylesheet, ".status-ready::before", "background"), "var(--success)");
  assert.equal(declared(formatterStylesheet, ".status-renamed::before", "background"), "var(--success)");
  assert.equal(declared(formatterStylesheet, ".status-failed::before", "background"), "var(--danger)");
  assert.doesNotMatch(formatterStylesheet, /text-transform:\s*uppercase/);
});

test("a background window grays its selection, focus ring, and default buttons but keeps meaning colors", () => {
  const active = rootVariables(tokensStylesheet, ":root");
  assert.equal(active["--selection-edge"], "var(--accent)", "the outline follows the accent while the window is in front");
  for (const selector of [":root.window-inactive", ":root.dark.window-inactive"]) {
    const inactive = rootVariables(tokensStylesheet, selector);
    for (const token of ["--selected", "--selection-edge", "--focus-ring"]) assert(inactive[token], `${selector} must set ${token}`);
    for (const token of ["--warn", "--danger", "--success", "--accent-fill"]) assert.equal(inactive[token], undefined, `${selector} must keep ${token}`);
    // A focus ring and selection outline are non-text indicators, so they need 3:1 against what they sit on.
    const theme = { ...rootVariables(tokensStylesheet, ":root"), ...(selector.includes("dark") ? rootVariables(tokensStylesheet, ":root.dark") : {}) };
    const ring = inactive["--focus-ring"].match(/#[0-9a-f]{6}/i)[0];
    assert.equal(inactive["--selection-edge"], ring, `${selector} draws the selection outline and focus ring alike`);
    for (const background of ["--bg", "--surface"]) {
      assert(contrast(ring, theme[background]) >= 3, `${selector} ring on ${background} is ${contrast(ring, theme[background]).toFixed(2)}:1`);
    }
  }
  for (const css of [stylesheet, formatterStylesheet]) {
    assert.match(css, /:root\.window-inactive button\.primary:not\(:disabled\) \{\s*border-color:\s*var\(--line\);\s*background:\s*var\(--surface-strong\);\s*color:\s*var\(--text\);/);
  }
  assert.match(stylesheet, /:root\.window-inactive \.toolbar-save\.has-unsaved-changes:not\(:disabled\) \{[^}]*background:\s*var\(--surface-strong\);/);
});

test("the column header casts a shadow only while rows are scrolled beneath it", () => {
  assert.match(stylesheet, /\.grid-wrap\.scrolled-down thead th::after \{[^}]*bottom:\s*-7px;[^}]*background:\s*linear-gradient\(var\(--header-shadow\), transparent\);[^}]*pointer-events:\s*none;/);
  for (const selector of [":root", ":root.dark"]) assert(rootVariables(tokensStylesheet, selector)["--header-shadow"], selector);
  const classes = new Set();
  const context = { grid: { scrollTop: 0, classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); context.toggles += 1; } } }, toggles: 0 };
  vm.createContext(context);
  vm.runInContext(`${sourceSection(source, "let gridScrolledDown = false;", "grid.addEventListener(\"scroll\"")}; this.update = updateHeaderShadow;`, context);
  for (const top of [0, 32, 400, 9000]) { context.grid.scrollTop = top; context.update(); }
  assert.deepEqual([...classes], ["scrolled-down"]);
  assert.equal(context.toggles, 1, "scrolling within the list does not touch the class again");
  context.grid.scrollTop = 0; context.update();
  assert.deepEqual([...classes], []);
});

test("lines on raised panels stand out as much in the dark theme as in the light one", () => {
  const panels = tokensStylesheet.match(/:root\.dark :is\(([^)]+)\) \{\s*--line:\s*(#[0-9a-f]{6});\s*\}/);
  assert(panels, "tokens.css lightens --line on dark raised panels");
  const selectors = panels[1].split(",").map(selector => selector.trim());
  for (const css of [stylesheet, formatterStylesheet]) {
    for (const { selectors: raised, declarations } of parseRules(css)) {
      if (declarations.get("background") !== "var(--surface-raised)") continue;
      for (const selector of raised.filter(each => /^\.[\w-]+$/.test(each))) assert(selectors.includes(selector), `${selector} keeps the grid's line color`);
    }
  }
  const ratio = (line, theme) => contrast(line, themeTokens(theme)("--surface-raised"));
  assert(ratio(panels[2], "dark") >= ratio(themeTokens("light")("--line"), "light") - 0.02);
});

test("the # and Art headings line up with the numbers and covers below them", () => {
  assert.equal(declared(stylesheet, "th.row-number", "text-align"), declared(stylesheet, "td.row-number", "text-align"));
  assert.equal(declared(stylesheet, "th.row-number", "padding-right"), "var(--space-6)");
  assert.equal(declared(stylesheet, 'th[data-column="cover_path"] .column-sort', "justify-content"), "center");
  assert.equal(declared(stylesheet, 'th[data-column="cover_path"] .sort-indicator', "position"), "absolute", "the hidden arrow must not shift the label");
});

test("grid lines do not cut through the outline of a selected range", () => {
  const shadows = declared(stylesheet, "td.cell.selected", "box-shadow").split(/,\s*(?=inset)/);
  const bottom = shadows.findIndex(shadow => shadow.includes("--edge-bottom-color"));
  for (const edge of ["--edge-left", "--edge-right"]) assert(shadows.findIndex(shadow => shadow.includes(edge)) < bottom, `${edge} is drawn above the row seam`);
  // The column seam spans the border, where shadows cannot reach, and ends in the outline color.
  const seam = "td.cell.selected.joins-right";
  assert.equal(declared(stylesheet, seam, "border-right-color"), "transparent");
  assert.equal(declared(stylesheet, seam, "background-origin"), "border-box");
  assert.match(declared(stylesheet, seam, "background-image"), /var\(--selection-edge\) 0 var\(--edge-top\),\s*var\(--seam\)[\s\S]*var\(--edge-bottom-color\) calc\(100% - var\(--edge-bottom\)\)/);
  // A shorthand would drop the yellow fill of a selected Find match, or the seam.
  assert.equal(declared(stylesheet, seam, "background"), undefined);
  for (const match of ["find-match", "find-current"]) assert.equal(declared(stylesheet, `.find-empty-fields tbody tr td.cell.${match}`, "background"), undefined);
});

test("Save all reserves the width of its Saving… label unless it shows only an icon", () => {
  assert.equal(declared(stylesheet, '.toolbar:not([data-compact~="primary"]) .toolbar-save', "min-width"), "96px");
  assert.equal(declared(stylesheet, ".toolbar-save", "min-width"), undefined);
});

test("shortcut rows are short enough for the sheet to fit the default window", () => {
  assert.equal(declaredPixels(stylesheet, ".shortcut-row", "min-height"), 28);
  assert.equal(declared(stylesheet, ".shortcut-row dt", "padding"), "var(--space-2) 0");
  assert.equal(declared(stylesheet, ".shortcut-group:last-child", "padding-bottom"), "0");
});

test("formatter filters style their counts without changing the Ready label", () => {
  assert.equal(declared(formatterStylesheet, ".filters span", "font-weight"), undefined);
  assert.equal(declared(formatterStylesheet, ".filters button > span:last-child", "font-weight"), "400");
  for (const [, label, count] of formatterHtml.matchAll(/data-filter="(\w+)"[^>]*>(?:.*?)<span id="([\w-]+)">0<\/span><\/button>/g)) assert.equal(count, `count-${label}`, "the count is the last span");
});

test("the two Import details lists share the window height when both show", () => {
  const shared = stylesheet.match(/([^{}]+)\{\s*max-height:\s*clamp\(90px, calc\(\(100vh - 290px\) \/ 2\), 360px\);\s*\}/)?.[1] || "";
  assert.match(shared, /section:not\(\.hidden\) ~ section:not\(\.hidden\) \.import-issue-list/, "the second list shrinks");
  assert.match(shared, /section:not\(\.hidden\):has\(~ section:not\(\.hidden\)\) \.import-issue-list/, "the first list shrinks");
});

test("the grid and formatter list draw their focus rings above their rows", () => {
  const level = (css, selector) => Number(declared(css, selector, "z-index"));
  const gridRing = "main:has(> .grid-wrap:not(.has-selection):focus-visible)::after";
  const listRing = ".result-table:has(.result-scroll:focus-visible)::after";
  for (const [css, ring, parent] of [[stylesheet, gridRing, "main"], [formatterStylesheet, listRing, ".result-table"]]) {
    assert.equal(declared(css, ring, "outline"), "var(--focus-ring)", ring);
    assert.equal(declared(css, ring, "pointer-events"), "none", ring);
    assert.equal(declared(css, parent, "position"), "relative", parent);
  }
  assert(level(stylesheet, gridRing) > level(stylesheet, "td.cell.multiline-editing"), "the ring clears every grid layer");
  assert(level(stylesheet, gridRing) < level(stylesheet, ".modal"), "dialogs cover the ring");
});

test("the filename pattern field shows one focus ring", () => {
  assert.equal(declared(formatterStylesheet, "#filename-scheme:focus", "border-color"), undefined);
  assert.equal(declared(formatterStylesheet, "#filename-scheme:focus-visible", "outline-offset"), "-1px");
});

test("the formatter's drop prompt covers the text behind it", () => {
  const cover = declared(formatterStylesheet, ".drop-hint", "background");
  assert.doesNotMatch(cover, /transparent/);
  for (const theme of ["light", "dark"]) {
    const resolve = themeTokens(theme);
    assert(contrast(resolve(declared(formatterStylesheet, ".drop-hint", "color")), resolve(cover)) >= 4.5, theme);
  }
});

test("the toolbar casts nothing over the grid below it", () => {
  assert.equal(declared(stylesheet, ".toolbar", "box-shadow"), undefined);
  assert.equal(declared(stylesheet, ".toolbar", "border-bottom"), "1px solid var(--line)");
});

test("an empty cover preview caption keeps its height", () => {
  assert.equal(declared(stylesheet, ".cover-preview-meta:empty", "display"), undefined);
  assert.equal(declared(stylesheet, ".cover-preview-meta:empty::before", "content"), '"\\00a0"');
});

test("a drop-down's options and its field start their text at the same place", () => {
  const space = step => Number(step.match(/^var\(--space-(\d+)\)$/)[1]);
  const field = declared(stylesheet, ".select-field select", "padding").split(" ");
  const option = declared(stylesheet, ".select-menu-option", "padding").split(" ");
  const menu = declared(stylesheet, ".select-menu", "padding");
  assert.equal(space(option[3]), 8, "options are inset like the other menus' items");
  assert.equal(space(field[3]), space(menu) + space(option[3]));
});

test("placeholders in the Find bar keep AA contrast", () => {
  for (const theme of ["light", "dark"]) {
    const resolve = themeTokens(theme);
    assert(contrast(resolve(declared(stylesheet, ".find-bar input::placeholder", "color")), resolve("--surface-strong")) >= 4.5, theme);
  }
});

test("an expanded multi-line editor covers the grid lines beside it", () => {
  const expanded = ".cell textarea.cell-editor[data-expanded]";
  assert.equal(declared(stylesheet, expanded, "left"), "-1px");
  assert.equal(declared(stylesheet, expanded, "width"), "calc(100% + 2px)");
  // The extra pixel on each side goes to padding, so the text does not rewrap.
  assert.equal(declaredPixels(stylesheet, expanded, "padding-inline"), 13);
});

test("ticked Custom layout boxes keep the app's blue in the dark theme", () => {
  assert.equal(declared(stylesheet, ".custom-layout-option input:checked", "color-scheme"), "light");
});

test("both windows give dialogs the same width and a filled Close button", () => {
  for (const css of [stylesheet, formatterStylesheet]) assert.match(declared(css, ".modal-card", "width"), /^min\(460px, /);
  for (const [markup, id] of [[html, "close-import-details"], [html, "close-save-errors"], [formatterHtml, "close-error-details"]]) {
    assert.match(markup, new RegExp(`<button id="${id}" class="primary"`));
  }
});

test("the Track Total column is wide enough for its heading", () => {
  assert(tagFieldDefinitions.trackTotal.width >= 120);
});
