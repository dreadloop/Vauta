import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { installDialogDismissal } from "../dialogs.js";
import { fileURLToPath } from "node:url";
import { renderShortcutSheet, shortcutKeys, shortcutSheetGroups } from "../shortcuts.js";
import { zoomShortcutAction } from "../track-state.js";
import { runMainSlices } from "./helpers/main-slices.js";
import { shortcutHarness } from "./helpers/shortcuts.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const flat = platform => Object.fromEntries(shortcutSheetGroups(platform).flatMap(group => group.items.map(item => [item.id, item.keys])));

test("the sheet groups shortcuts and labels them for the platform", () => {
  const mac = shortcutSheetGroups("MacIntel");
  assert.deepEqual(mac.map(group => group.title), ["General", "Selection", "Editing", "Find", "Cover art"]);
  const macKeys = flat("MacIntel");
  assert.deepEqual(macKeys.open, ["⌘O"]);
  assert.deepEqual(macKeys.zoom, ["⌘=", "⌘−", "⌘0"]);
  assert.deepEqual(macKeys.settings, ["⌘,"]);
  assert.deepEqual(macKeys.shortcuts, ["⌘/"]);
  assert.deepEqual(macKeys.undo, ["⌘Z", "⇧⌘Z"]);
  assert.deepEqual(macKeys.preview, ["Space"]);
  assert.deepEqual(macKeys.stepPreview, ["←↑↓→"], "the preview steps with all four arrows");
  assert.deepEqual(macKeys.clear, ["⌫", "⌦"], "Delete clears cells as Backspace does");
  assert.deepEqual(macKeys.lineBreak, ["⇧↩"]);
  assert.deepEqual(macKeys.moveToEdge, ["⌘←↑↓→"]);

  const windows = flat("Win32");
  assert.equal(windows.settings, undefined, "Settings has no shortcut outside macOS, so the sheet leaves it out");
  assert.deepEqual(windows.shortcuts, ["Ctrl+/"]);
  assert.deepEqual(windows.replace, ["Ctrl+Shift+F"]);
  assert.deepEqual(windows.cellMenu, ["Menu", "Shift+F10"]);
  assert.deepEqual(windows.clear, ["Backspace", "Delete"]);
  assert.deepEqual(windows.lineBreak, ["Shift+Enter"]);
  assert.deepEqual(windows.moveToEdge, ["Ctrl+←↑↓→"]);
  assert.deepEqual(windows.undo, ["Ctrl+Z", "Ctrl+Y"], "Windows apps redo with Ctrl+Y");
  assert.deepEqual(flat("Linux x86_64"), { ...windows, undo: ["Ctrl+Z", "Ctrl+Shift+Z"] });

  const preview = mac.find(group => group.title === "Cover art").items[0];
  assert.equal(preview.context, "On an Art cell");
  assert.throws(() => shortcutKeys("nope", "MacIntel"), /Unknown shortcut nope/);
});

test("zoom and Settings keys on the sheet match the keys Vauta handles", async () => {
  const [zoom, lib] = await Promise.all([
    readFile(path.join(projectRoot, "src-tauri", "src", "zoom.rs"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);
  for (const accelerator of ["Command+=", "Command+-", "Command+0"]) assert.ok(zoom.includes(`Some("${accelerator}")`), accelerator);
  assert.ok(lib.includes('Some("Command+,")'));
  const press = key => ({ key, ctrlKey: true, metaKey: false, altKey: false, defaultPrevented: false });
  assert.deepEqual(["=", "-", "0"].map(key => zoomShortcutAction(press(key), false)), ["in", "out", "reset"]);
});

function fakeDocument() {
  const element = tag => {
    const node = { tag, className: "", textContent: "", children: [] };
    node.append = (...children) => node.children.push(...children);
    node.replaceChildren = (...children) => { node.children = children; };
    return node;
  };
  return { createElement: element, root: element("div") };
}

test("the sheet renders each group as a titled list of labels and key caps", () => {
  const document = fakeDocument();
  renderShortcutSheet(document, document.root, "MacIntel");
  const [general] = document.root.children;
  assert.equal(general.className, "shortcut-group");
  const [heading, list] = general.children;
  assert.equal(heading.textContent, "General");
  const zoom = list.children.find(row => row.children[0].textContent === "Zoom");
  assert.equal(zoom.children[0].children[0].textContent, "In, out, actual size");
  assert.deepEqual(zoom.children[1].children.map(key => [key.tag, key.textContent]), [["kbd", "⌘="], ["kbd", "⌘−"], ["kbd", "⌘0"]]);
  const art = document.root.children.at(-1).children[1].children[0].children[0];
  assert.equal(art.textContent, "Preview the cover");
  assert.equal(art.children[0].className, "shortcut-context");
  assert.equal(art.children[0].textContent, "On an Art cell");
});

test("Cmd or Ctrl+/ reaches the sheet's toggle, also where the keyboard reports ?", () => {
  for (const init of [{}, { key: "?", shiftKey: true }, { metaKey: false, ctrlKey: true }]) {
    const { calls, press } = shortcutHarness();
    assert.equal(press(init.key || "/", init).prevented, true, JSON.stringify(init));
    assert.deepEqual(calls, ["shortcuts"]);
  }
  const covered = shortcutHarness({ modalOpen: true });
  assert.equal(covered.press("/").prevented, false, "another open dialog keeps the key");
  assert.deepEqual(covered.calls, []);
  const altered = shortcutHarness();
  altered.press("/", { altKey: true });
  assert.deepEqual(altered.calls, []);
});

// Loads the sheet's code and the real global Cmd or Ctrl handler together and
// sends each key through every keydown listener in registration order, as the
// browser does, so one listener cannot undo another's work unnoticed.
function sheetHarness({ editing = null, finishes = true } = {}) {
  const listeners = [];
  const log = [];
  const classes = new Set(["hidden"]);
  let otherModal = false;
  const modal = {
    classList: { contains: name => classes.has(name) },
    addEventListener: (type, callback) => { if (type === "pointerdown") listeners.backdrop = callback; },
  };
  const buttons = {};
  const grid = { id: "grid-wrap" };
  const state = { editing, tracks: [], selected: { selectAll() {} } };
  const context = {
    shortcutsModal: modal, showShortcutsAction: {}, state, startupRecoveryBlocked: false, savingChanges: false, revertingSelection: false,
    $: selector => (selector === "#grid-wrap" ? grid : (buttons[selector] ||= {})),
    finishActiveEdit: () => { log.push("finish edit"); if (finishes) state.editing = null; return finishes; },
    document: {
      addEventListener: (type, callback) => { if (type === "keydown") listeners.push(callback); },
      querySelector: selector => {
        if (selector === ".modal:not(.hidden)") return !classes.has("hidden") || otherModal ? {} : null;
        if (selector === ".modal:not(.hidden):not(#shortcuts-modal)") return otherModal ? {} : null;
        throw new Error(selector);
      },
      querySelectorAll: () => [...(classes.has("hidden") ? [] : [modal]), ...(otherModal ? [{}] : [])],
    },
    installDialogDismissal,
    showModal: (_modal, returnFocus) => { classes.delete("hidden"); log.push(returnFocus ? `show, return to ${returnFocus.id}` : "show"); },
    hideModal: () => { classes.add("hidden"); log.push("hide"); },
    coverPreviewIsTopmost: () => false,
  };
  runMainSlices(context,
    ["function shortcutsOpen()", "const coverPreviewCard ="],
    ['document.addEventListener("keydown", event => {\n  if (!(event.metaKey || event.ctrlKey) || startupRecoveryBlocked) return;', "function handleSelectionEscape("]);
  const key = (name, init = {}) => {
    const event = {
      key: name, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, prevented: false,
      target: { closest: () => null },
      get defaultPrevented() { return this.prevented; },
      preventDefault() { this.prevented = true; }, ...init,
    };
    for (const listener of listeners) listener(event);
    return event;
  };
  return { context, listeners, log, key, buttons, modal, isOpen: () => !classes.has("hidden"), setOtherModal: open => { otherModal = open; } };
}

test("Cmd or Ctrl+/ opens and then closes the sheet with every listener running", () => {
  const h = sheetHarness();
  assert.equal(h.listeners.length, 2, "the sheet's listener and the global handler both run");
  for (const init of [{ metaKey: true }, { ctrlKey: true }]) {
    assert.equal(h.key("/", init).prevented, true);
    assert.equal(h.isOpen(), true, JSON.stringify(init));
    assert.equal(h.key("/", init).prevented, true);
    assert.equal(h.isOpen(), false, `a second press closes the sheet: ${JSON.stringify(init)}`);
  }
  assert.deepEqual(h.log, ["show", "hide", "show", "hide"]);
});

test("the sheet opens from Settings and closes with Escape, its button, or the backdrop", () => {
  const h = sheetHarness();
  h.context.showShortcutsAction.onclick();
  assert.equal(h.isOpen(), true);
  h.context.showShortcutsAction.onclick();
  assert.deepEqual(h.log, ["show"], "a second press does not stack another sheet");

  assert.equal(h.key("a").prevented, false);
  assert.equal(h.key("Escape").prevented, true);
  assert.equal(h.isOpen(), false);

  h.context.showShortcuts();
  h.buttons["#close-shortcuts"].onclick();
  assert.equal(h.isOpen(), false);

  h.context.showShortcuts();
  h.listeners.backdrop({ target: {} });
  assert.equal(h.isOpen(), true, "a press inside the card keeps the sheet open");
  h.listeners.backdrop({ target: h.modal });
  assert.equal(h.isOpen(), false);
});

test("opening the sheet from a cell editor commits the edit first and returns focus to the grid", () => {
  const h = sheetHarness({ editing: { trackId: 1, key: "title" } });
  h.key("/", { metaKey: true, target: { closest: selector => (/input/.test(selector) ? {} : null) } });
  assert.deepEqual(h.log, ["finish edit", "show, return to grid-wrap"]);
  assert.equal(h.isOpen(), true);

  const invalid = sheetHarness({ editing: { trackId: 1, key: "year" }, finishes: false });
  invalid.key("/", { metaKey: true });
  assert.deepEqual(invalid.log, ["finish edit"], "an edit that fails validation keeps its editor and the sheet stays closed");
  assert.equal(invalid.isOpen(), false);
});

test("the sheet does not open over another dialog or close under one", () => {
  const h = sheetHarness();
  h.setOtherModal(true);
  h.context.showShortcuts();
  assert.equal(h.isOpen(), false);
  h.setOtherModal(false);
  h.context.showShortcuts();
  h.setOtherModal(true);
  assert.equal(h.key("Escape").prevented, false);
  assert.equal(h.key("/", { metaKey: true }).prevented, false);
  assert.equal(h.isOpen(), true);
});

test("Settings offers the sheet and the page holds its dialog", async () => {
  const [html, styles] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "styles.css"), "utf8"),
  ]);
  assert.match(html, /id="custom-layout-row"[\s\S]+?<span class="settings-label">Shortcuts<kbd id="show-shortcuts-key" aria-hidden="true"><\/kbd><\/span>[\s\S]+?<button id="show-shortcuts"[^>]*aria-haspopup="dialog" aria-label="Show keyboard shortcuts">Show…<\/button>/);
  assert.match(html, /id="shortcuts-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">\s*<div class="modal-card shortcuts-card" tabindex="-1" data-initial-focus>/);
  assert.match(html, /id="close-shortcuts"[^>]*aria-label="Close keyboard shortcuts"/);
  assert.match(styles, /\.shortcut-groups \{[^}]*columns:\s*2 280px;/);
  assert.doesNotMatch(styles.match(/\.shortcut-groups \{[^}]*\}/)[0], /overflow|height/, "a height on the column box would overflow sideways");
  assert.match(styles, /\.shortcuts-body \{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/);
  assert.match(html, /<div class="shortcuts-body"><div id="shortcut-groups" class="shortcut-groups"><\/div><\/div>/);
  assert.match(styles, /\.shortcut-group \{[^}]*break-inside:\s*avoid;/);
});
