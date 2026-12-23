import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function functionSource(start, end) { return sourceSection(source, start, end); }

test("close prompt focuses Save and close while other modals keep their first control", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<button id="close-save"[^>]*data-initial-focus[^>]*>Save and close<\/button>/);
  let focused;
  const first = { getClientRects: () => [{}], hasAttribute: () => false, focus() { focused = "first"; } };
  const continuation = { getClientRects: () => [{}], hasAttribute: () => true, focus() { focused = "continue"; } };
  const context = { document: {activeElement: {}, querySelector: () => null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, selectMenus: [], getComputedStyle: () => ({ visibility: "visible" }), requestAnimationFrame: callback => callback() };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  const card = { focus() { focused = "card"; } };
  const modal = (preferred, container = null) => ({ classList: {remove() {}, contains: () => false},
    querySelectorAll: () => preferred ? [first, preferred] : [first],
    querySelector: selector => (selector === '[data-initial-focus][tabindex="-1"]' ? container : null) });
  context.showModal(modal(continuation));
  assert.equal(focused, "continue");
  context.showModal(modal(null));
  assert.equal(focused, "first");
  context.showModal(modal(null, card));
  assert.equal(focused, "card", "a dialog can start on a container outside the Tab order, so no button shows a ring");
});

test("overlapping save modals retain the original focus target until the last closes", () => {
  let focused = 0;
  const visible = new Set();
  const modal = () => { const value = {querySelector: () => null, classList: {remove: () => visible.add(value), add: () => visible.delete(value)}}; return value; };
  const first = modal(), second = modal();
  const context = { document: {activeElement: {focus: () => focused++}, querySelector: () => visible.size ? {} : null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, selectMenus: [], requestAnimationFrame() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  context.showModal(first);
  context.document.activeElement = {focus() {throw new Error("Focus returned to hidden progress dialog");}};
  context.showModal(second); context.hideModal(first);
  assert.equal(focused, 0); context.hideModal(second); assert.equal(focused, 1);
});

test("a dialog that opens over a drop-down's menu returns focus to the drop-down", () => {
  const focused = [];
  const field = { focus() { focused.push("field"); } };
  const option = { focus() { focused.push("hidden option"); } };
  const document = { activeElement: option, querySelector: () => null };
  const context = { document, settingsPanel: { contains: () => false }, closeSettingsPanel() {}, requestAnimationFrame() {},
    selectMenus: [{ close() { document.activeElement = field; } }] };
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", "function trapModalFocus("), context);
  const dialog = { classList: { add() {}, remove() {} } };
  context.showModal(dialog);
  context.hideModal(dialog);
  assert.deepEqual(focused, ["field"]);
});

test("a drop-down picked with the mouse hides its ring until a navigation key or focus leaves", () => {
  const listeners = {};
  const target = { addEventListener(type, handler, capture) { assert.equal(capture, true); listeners[type] = handler; } };
  const element = tag => {
    const node = { dataset: {}, matches: selector => selector === tag };
    node.closest = selector => selector === tag ? node : null;
    return node;
  };
  const select = element("select");
  const button = element("button");
  const context = {};
  vm.createContext(context);
  vm.runInContext(functionSource("function installSelectPointerFocus(", "installSelectPointerFocus(document);"), context);
  context.installSelectPointerFocus(target);
  const marked = node => Object.hasOwn(node.dataset, "pointerFocus");

  listeners.pointerdown({ target: button });
  assert.equal(marked(button), false, "only drop-downs are marked");
  listeners.pointerdown({ target: select });
  assert.equal(marked(select), true, "a mouse press marks the drop-down");
  listeners.keydown({ target: select, key: "s", metaKey: true });
  listeners.keydown({ target: select, key: "f", ctrlKey: true });
  assert.equal(marked(select), true, "shortcuts do not bring the ring back");
  listeners.keydown({ target: select, key: "ArrowDown" });
  assert.equal(marked(select), false, "a navigation key brings the ring back");
  listeners.pointerdown({ target: select });
  listeners.focusout({ target: select });
  assert.equal(marked(select), false, "leaving the drop-down clears the mark");

  const stylesheet = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(stylesheet, /select\[data-pointer-focus\]:focus-visible \{\s*outline:\s*none;/);
  assert.match(stylesheet, /\.find-bar select:focus:not\(\[data-pointer-focus\]\) \{/);
});
