import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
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

  const windows = flat("Win32");
  assert.equal(windows.settings, undefined, "Settings has no shortcut outside macOS, so the sheet leaves it out");
  assert.deepEqual(windows.shortcuts, ["Ctrl+/"]);
  assert.deepEqual(windows.replace, ["Ctrl+Shift+F"]);
  assert.deepEqual(windows.cellMenu, ["Menu", "Shift+F10"]);
  assert.deepEqual(flat("Linux x86_64"), windows);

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

test("Cmd or Ctrl+/ opens the sheet, also where the keyboard reports ?", () => {
  for (const init of [{}, { key: "?", shiftKey: true }, { metaKey: false, ctrlKey: true }]) {
    const { calls, press } = shortcutHarness();
    assert.equal(press(init.key || "/", init).prevented, true, JSON.stringify(init));
    assert.deepEqual(calls, ["shortcuts"]);
  }
  const open = shortcutHarness({ shortcutsOpen: true });
  assert.equal(open.press("/").prevented, false, "an open sheet handles the key itself");
  assert.deepEqual(open.calls, []);
  const altered = shortcutHarness();
  altered.press("/", { altKey: true });
  assert.deepEqual(altered.calls, []);
});

function sheetHarness() {
  const handlers = {};
  const log = [];
  const classes = new Set(["hidden"]);
  let otherModal = false;
  const modal = {
    classList: { contains: name => classes.has(name) },
    addEventListener: (type, callback) => { handlers[`modal.${type}`] = callback; },
  };
  const buttons = {};
  const context = {
    shortcutsModal: modal, showShortcutsAction: {},
    $: selector => (buttons[selector] ||= {}),
    document: {
      addEventListener: (type, callback) => { handlers[type] = callback; },
      querySelector: selector => {
        if (selector === ".modal:not(.hidden)") return !classes.has("hidden") || otherModal ? {} : null;
        if (selector === ".modal:not(.hidden):not(#shortcuts-modal)") return otherModal ? {} : null;
        throw new Error(selector);
      },
    },
    showModal: () => { classes.delete("hidden"); log.push("show"); },
    hideModal: () => { classes.add("hidden"); log.push("hide"); },
  };
  runMainSlices(context, ["function shortcutsOpen()", "const coverPreviewModal ="]);
  const key = (name, init = {}) => {
    const event = { key: name, metaKey: false, ctrlKey: false, altKey: false, prevented: false, preventDefault() { this.prevented = true; }, ...init };
    handlers.keydown(event);
    return event;
  };
  return { context, handlers, log, key, buttons, modal, isOpen: () => !classes.has("hidden"), setOtherModal: open => { otherModal = open; } };
}

test("the sheet opens from Settings and closes with Escape, Cmd or Ctrl+/, its button, or the backdrop", () => {
  const h = sheetHarness();
  h.context.showShortcutsAction.onclick();
  assert.equal(h.isOpen(), true);
  h.context.showShortcutsAction.onclick();
  assert.deepEqual(h.log, ["show"], "a second press does not stack another sheet");

  assert.equal(h.key("a").prevented, false);
  assert.equal(h.key("Escape").prevented, true);
  assert.equal(h.isOpen(), false);

  h.context.showShortcuts();
  assert.equal(h.key("/", { metaKey: true }).prevented, true);
  assert.equal(h.isOpen(), false);

  h.context.showShortcuts();
  h.buttons["#close-shortcuts"].onclick();
  assert.equal(h.isOpen(), false);

  h.context.showShortcuts();
  h.handlers["modal.pointerdown"]({ target: {} });
  assert.equal(h.isOpen(), true, "a press inside the card keeps the sheet open");
  h.handlers["modal.pointerdown"]({ target: h.modal });
  assert.equal(h.isOpen(), false);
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
  assert.equal(h.isOpen(), true);
});

test("Settings offers the sheet and the page holds its dialog", async () => {
  const [html, styles] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "styles.css"), "utf8"),
  ]);
  assert.match(html, /id="custom-layout-row"[\s\S]+?<span class="settings-label">Shortcuts<\/span>[\s\S]+?<button id="show-shortcuts"[^>]*aria-haspopup="dialog" aria-label="Show keyboard shortcuts">Show<kbd id="show-shortcuts-key" aria-hidden="true"><\/kbd><\/button>/);
  assert.match(html, /id="shortcuts-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">\s*<div class="modal-card shortcuts-card" tabindex="-1" data-initial-focus>/);
  assert.match(html, /id="close-shortcuts"[^>]*aria-label="Close keyboard shortcuts"/);
  assert.match(styles, /\.shortcut-groups \{[^}]*columns:\s*2 280px;/);
  assert.match(styles, /\.shortcut-group \{[^}]*break-inside:\s*avoid;/);
});
