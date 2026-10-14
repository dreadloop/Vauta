import test from "node:test";
import assert from "node:assert/strict";
import { artworkDropScale, newerZoomSnapshot, zoomShortcutAction } from "../track-state.js";
import { installZoomControls } from "../zoom.js";

const event = (key, props = {}) => ({ key, ctrlKey: true, preventDefault() { this.defaultPrevented = true; }, ...props });
test("zoom shortcuts reserve the platform modifier and preserve other shortcuts", () => {
  for (const [key, action] of [["-", "out"], ["=", "in"], ["+", "in"], ["0", "reset"]]) {
    assert.equal(zoomShortcutAction(event(key), false), action);
    assert.equal(zoomShortcutAction(event(key, {metaKey: true, ctrlKey: false}), true), key === "+" ? "in" : null);
  }
  for (const props of [{ctrlKey: false}, {altKey: true}, {metaKey: true}, {isComposing: true}, {defaultPrevented: true}]) {
    assert.equal(zoomShortcutAction(event("=", props), false), null);
  }
  assert.equal(zoomShortcutAction(event("a"), false), null);
  assert.equal(zoomShortcutAction(event("=", {repeat: true}), false), "in");
});
test("zoom reconciliation ignores stale and invalid snapshots", () => {
  const current = {percent: 120, revision: 5};
  for (const incoming of [null, {percent: 110, revision: 4}, current, {percent: 115, revision: 6}, {percent: 160, revision: 6}, {percent: 100, revision: NaN}]) {
    assert.equal(newerZoomSnapshot(current, incoming), current);
  }
  const incoming = {percent: 100, revision: 6};
  assert.equal(newerZoomSnapshot(current, incoming), incoming);
});
test("native drop scale includes zoom once with platform-specific pixel units", () => {
  assert.equal(artworkDropScale("Linux", 2, 150), 1.5);
  assert.equal(artworkDropScale("Win32", 3, 150), 3);
  // macOS browser drops bypass this native-coordinate helper.
  for (const percent of [80, 100, 150]) assert.equal(artworkDropScale("MacIntel", 2, percent), percent / 100);
});

function harness() {
  const events = new Map(), handlers = new Map(), controlHandlers = new Map(), calls = [], errors = [], diagnostics = [], changes = [];
  const document = { documentElement: {dataset: {}}, addEventListener(type, callback) { handlers.set(type, callback); } };
  const control = {value: "100", disabled: true, addEventListener(type, callback) { controlHandlers.set(type, callback); }};
  const tauri = { event: { async listen(type, callback) {events.set(type, callback); return () => events.delete(type); }}, core: {async invoke(command, args) {
    calls.push([command, args]);
    return {percent: command === "get_zoom" ? 100 : args?.percent || 110, revision: calls.length};
  }}};
  return { events, handlers, controlHandlers, calls, errors, diagnostics, changes, document, control, tauri,
    options: {tauri, document, platform: "Win32", control, onChange: percent => changes.push(percent), onError: (error, detail) => { errors.push(error); diagnostics.push(detail); }} };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("listen-before-read keeps Settings synchronized despite event/response races", async () => {
  const h = harness();
  h.tauri.core.invoke = async () => {
    assert(h.events.has("zoom-changed"));
    h.events.get("zoom-changed")({payload: {percent: 130, revision: 2}});
    return {percent: 100, revision: 1};
  };
  await installZoomControls(h.options);
  assert.equal(h.control.value, "130"); assert.equal(h.control.disabled, false);
  assert.deepEqual(h.changes, [130]);
  h.events.get("zoom-changed")({payload: {percent: 140, revision: 3, warning: "Not remembered"}});
  assert.equal(h.control.value, "140"); assert.deepEqual(h.errors, ["Not remembered."]); assert.deepEqual(h.diagnostics, ["Not remembered"]);
});
test("rapid shortcuts serialize requests, including reset and dropdown selection", async () => {
  const h = harness();
  await installZoomControls(h.options);
  let release;
  h.tauri.core.invoke = async (command, args) => {
    h.calls.push([command, args]);
    if (h.calls.length === 2) await new Promise(resolve => {release = resolve;});
    return {percent: args.percent || 110, revision: h.calls.length};
  };
  const key = h.handlers.get("keydown");
  const first = event("=", {target: {tagName: "INPUT"}});
  key(first); key(event("-")); key(event("0"));
  h.control.value = "150"; h.controlHandlers.get("change")();
  assert.equal(first.defaultPrevented, true);
  assert.equal(h.calls.length, 2);
  release(); await settle();
  assert.deepEqual(h.calls.slice(1), [["step_zoom", {direction: 1}], ["step_zoom", {direction: -1}], ["set_zoom", {percent: 100}], ["set_zoom", {percent: 150}]]);
  assert.equal(h.control.value, "150");
});
test("failed changes recover the displayed value and continue processing", async () => {
  const h = harness(); await installZoomControls(h.options);
  h.tauri.core.invoke = async () => {throw new Error("native failure");};
  h.control.value = "150"; h.controlHandlers.get("change")(); await settle();
  assert.equal(h.control.value, "100"); assert.equal(h.errors[0], "Could not change zoom."); assert.equal(h.diagnostics[0], "native failure");
});
test("pending zoom input is bounded", async () => {
  const h = harness(); await installZoomControls(h.options);
  let release;
  h.tauri.core.invoke = () => new Promise(resolve => {release = resolve;});
  for (let i = 0; i < 40; i++) h.handlers.get("keydown")(event("="));
  assert.equal(h.errors.length, 7);
  release({percent: 110, revision: 2});
});

test("unsupported Settings values are restored without invoking native zoom", async () => {
  const h = harness(); await installZoomControls(h.options);
  for (const value of ["", "79", "115", "151", "NaN", "Infinity"]) {
    h.control.value = value; h.controlHandlers.get("change")(); await settle();
    assert.equal(h.control.value, "100");
  }
  assert.deepEqual(h.calls, [["get_zoom", undefined]]);
  assert.equal(h.errors.length, 6);
});


test("native zoom errors reach the existing error surface without changing Settings", async () => {
  const h = harness(); await installZoomControls(h.options);
  h.events.get("zoom-error")({payload: "native menu failed"});
  assert.deepEqual(h.errors, ["Could not change zoom."]);
  assert.deepEqual(h.diagnostics, ["native menu failed"]);
  assert.equal(h.control.value, "100");
  assert.deepEqual(h.changes, [100]);
});

test("failed initialization removes listeners and leaves zoom unavailable", async () => {
  for (const eventBeforeFailure of [false, true]) {
    const h = harness();
    h.tauri.core.invoke = async () => {
      if (eventBeforeFailure) h.events.get("zoom-changed")({payload: {percent:130, revision:2}});
      throw new Error("get_zoom failed");
    };
    await assert.rejects(installZoomControls(h.options), /get_zoom failed/);
    assert.equal(h.events.size, 0);
    assert.equal(h.control.disabled, true);
    assert.equal(h.document.documentElement.dataset.zoomPercent, undefined);
    assert.equal(h.document.documentElement.dataset.zoomRevision, undefined);
    assert.equal(h.handlers.size, 0);
    assert.equal(h.controlHandlers.size, 0);
  }
});

test("macOS falls back to all frontend shortcuts when native menu setup fails", async () => {
  const h = harness(); h.options.platform = "MacIntel";
  const invoke = h.tauri.core.invoke;
  h.tauri.core.invoke = async (...args) => ({...await invoke(...args), nativeShortcuts: false});
  await installZoomControls(h.options);
  for (const key of ["-", "=", "+", "0"]) {
    const input = event(key, {metaKey:true, ctrlKey:false});
    h.handlers.get("keydown")(input); assert.equal(input.defaultPrevented, true); await settle();
  }
  assert.deepEqual(h.calls.slice(1), [["step_zoom", {direction:-1}], ["step_zoom", {direction:1}], ["step_zoom", {direction:1}], ["set_zoom", {percent:100}]]);
});


test("partial listener installation failures clean up the registered listener", async () => {
  for (const failAt of ["zoom-changed", "zoom-error"]) {
    const h = harness(); const listen = h.tauri.event.listen;
    h.tauri.event.listen = async (...args) => {
      if (args[0] === failAt) throw new Error("listener unavailable");
      return listen(...args);
    };
    await assert.rejects(installZoomControls(h.options), /listener unavailable/);
    assert.equal(h.events.size,0); assert.equal(h.calls.length,0);
    assert.equal(h.control.disabled,true); assert.equal(h.handlers.size,0);
  }
});


test("unavailable-menu guidance mentions Settings only when the window has its Zoom control", async () => {
  for (const hasSettings of [true, false]) {
    const h = harness();
    h.options.platform = "MacIntel";
    if (!hasSettings) h.options.control = null;
    h.tauri.core.invoke = async () => ({ percent: 100, revision: 0, nativeShortcuts: false });
    await installZoomControls(h.options);
    assert.equal(h.errors.length, 1);
    assert.equal(h.errors[0].includes("Settings"), hasSettings);
    assert.match(h.errors[0], /⌘−.*⌘=.*⌘0/);
  }
});
