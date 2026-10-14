import assert from "node:assert/strict";
import test from "node:test";
import { createWindowChrome } from "../window-chrome.js";

function harness(platform = "MacIntel") {
  const root = { dataset: {}, style: { setProperty(name, value) { this[name] = value; } } };
  const errors = [];
  let resize;
  let fullscreen = false;
  let queries = 0;
  const appWindow = {
    async onResized(handler) { resize = handler; },
    async isFullscreen() { queries++; return fullscreen; },
  };
  const chrome = createWindowChrome({ appWindow, document: { documentElement: root }, platform,
    onError: error => errors.push(error) });
  return { root, chrome, appWindow, errors, resize: () => resize(), fullscreen: value => { fullscreen = value; }, queries: () => queries };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("native fullscreen changes remove and restore the windowed toolbar inset", async () => {
  const h = harness(); await h.chrome.ready;
  assert.equal(h.root.dataset.platform, "macos");
  assert.equal(h.root.dataset.fullscreen, "false");
  h.fullscreen(true); await h.resize();
  assert.equal(h.root.dataset.fullscreen, "true");
  h.chrome.setZoom(150);
  assert.equal(h.root.style["--window-controls-inset"], "48px");
  h.fullscreen(false); await h.resize();
  assert.equal(h.root.dataset.fullscreen, "false");
  h.chrome.setZoom(80);
  assert.equal(h.root.style["--window-controls-inset"], "90px");
});

test("resize bursts retain one active query and discard an obsolete fullscreen result", async () => {
  const h = harness(); await h.chrome.ready;
  let release;
  let queries = 0;
  h.appWindow.isFullscreen = () => { queries++; return new Promise(resolve => { release = resolve; }); };
  const refresh = h.resize();
  for (let i = 0; i < 50; i++) h.resize();
  assert.equal(queries, 1);
  release(true); await settle();
  assert.equal(h.root.dataset.fullscreen, "false", "Obsolete state must not move Open");
  assert.equal(queries, 2);
  release(false); await refresh;
  assert.equal(h.root.dataset.fullscreen, "false");
});

test("a failed fullscreen query retains the last geometry and a later resize retries", async () => {
  const h = harness(); await h.chrome.ready;
  h.appWindow.isFullscreen = async () => { throw new Error("Native query failed"); };
  await h.resize();
  assert.equal(h.root.dataset.fullscreen, "false");
  assert.match(h.errors[0], /Native query failed/);
  h.appWindow.isFullscreen = async () => true;
  await h.resize();
  assert.equal(h.root.dataset.fullscreen, "true");
});

test("other platforms keep their existing toolbar and native title bar", async () => {
  const h = harness("Win32"); await h.chrome.ready;
  h.chrome.setZoom(150);
  assert.deepEqual(h.root.dataset, {});
  assert.equal(h.queries(), 0);
  assert.equal(h.root.style["--window-controls-inset"], undefined);
});
