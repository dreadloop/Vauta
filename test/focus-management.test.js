import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as state from "../track-state.js";
import { sourceSection } from "./helpers/source-section.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
function functionSource(start, end) { return sourceSection(source, start, end); }

test("close prompt focuses Continue editing while other modals keep their first control", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<button id="close-cancel"[^>]*data-initial-focus[^>]*>Continue editing<\/button>/);
  let focused;
  const first = { getClientRects: () => [{}], hasAttribute: () => false, focus() { focused = "first"; } };
  const continuation = { getClientRects: () => [{}], hasAttribute: () => true, focus() { focused = "continue"; } };
  const context = { document: {activeElement: {}, querySelector: () => null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, getComputedStyle: () => ({ visibility: "visible" }), requestAnimationFrame: callback => callback() };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  const modal = preferred => ({ classList: {remove() {}, contains: () => false},
    querySelectorAll: () => preferred ? [first, preferred] : [first] });
  context.showModal(modal(continuation));
  assert.equal(focused, "continue");
  context.showModal(modal(null));
  assert.equal(focused, "first");
});

test("overlapping save modals retain the original focus target until the last closes", () => {
  let focused = 0;
  const visible = new Set();
  const modal = () => { const value = {querySelector: () => null, classList: {remove: () => visible.add(value), add: () => visible.delete(value)}}; return value; };
  const first = modal(), second = modal();
  const context = { document: {activeElement: {focus: () => focused++}, querySelector: () => visible.size ? {} : null},
    settingsPanel: {contains: () => false}, closeSettingsPanel() {}, requestAnimationFrame() {} };
  context.statusError = (fallback, error) => context.status(state.errorPresentation(error, fallback).message);
  vm.createContext(context);
  vm.runInContext(functionSource("let modalReturnFocus =", 'function trapModalFocus('), context);
  context.showModal(first);
  context.document.activeElement = {focus() {throw new Error("Focus returned to hidden progress dialog");}};
  context.showModal(second); context.hideModal(first);
  assert.equal(focused, 0); context.hideModal(second); assert.equal(focused, 1);
});
