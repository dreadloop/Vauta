import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { formatCoverCellDiagnostics, formatTrackCountDiagnostics, POLL_INTERVAL_MS, WebDriverClient } from "../e2e/webdriver-client.js";
import { collectInteractionDiagnostics, installInteractionDiagnostics } from "../e2e/interaction-diagnostics.js";

test("track-count timeout diagnostics include startup import state", () => {
  assert.equal(formatTrackCountDiagnostics({
    trackCount: "0 tracks",
    status: "Scanning folders and reading tags…",
    importAppearsActive: true,
    importIssuesAvailable: false,
    importIssueSummary: null,
  }), 'actual track count: "0 tracks"; status: "Scanning folders and reading tags…"; import appears active: true; import issues available: false; import issue summary: null');
});

test("cover-cell timeout diagnostics include the cached cell value and content", () => {
  assert.equal(formatCoverCellDiagnostics({
    cellValue: "embedded-artwork||loading",
    cellContent: "<span>…</span>",
    status: "Reverted 1 selected value to its last saved value.",
  }), 'cell data-value: "embedded-artwork||loading"; cell content: "<span>…</span>"; status: "Reverted 1 selected value to its last saved value."');
});

test("interaction diagnostics retain a bounded event history without changing events or focus", () => {
  const listeners = new Map();
  const context = { window: {}, document: { hasFocus: () => false, addEventListener: (type, listener, capture) => {
    assert.equal(capture, true);
    listeners.set(type, listener);
  } } };
  vm.runInNewContext(`(${installInteractionDiagnostics.toString()})();`, context);
  const target = Object.freeze({ tagName: "INPUT", id: "", value: "x".repeat(1_000_000),
    closest: () => ({ dataset: { key: "title", row: "0" } }) });
  for (let index = 0; index < 100; index++) {
    listeners.get("keydown")(Object.freeze({ type: "keydown", target, key: String(index) }));
  }
  assert.equal(context.window.__vautaE2eInteractionEvents.length, 64);
  assert.equal(context.window.__vautaE2eInteractionEvents[0].key, "36");
  assert.equal(context.window.__vautaE2eInteractionEvents.at(-1).valueLength, 1_000_000);
  assert.equal(context.window.__vautaE2eInteractionEvents.at(-1).focused, false);
  assert.equal(Object.hasOwn(context.window.__vautaE2eInteractionEvents.at(-1), "value"), false);
});

test("window activation retries an acknowledged request without focus and keeps the original deadline", async () => {
  for (const eventuallyFocused of [true, false]) {
    let now = 0, activations = 0;
    const context = {
      Date: {now: () => now}, delay: async milliseconds => { now += milliseconds; }, POLL_INTERVAL_MS,
      activate: async () => { activations++; return null; },
      focused: async () => eventuallyFocused && activations >= 2,
    };
    const browser = vm.runInNewContext(`({
      executeAsync: activate, executeSync: focused,
      ${WebDriverClient.prototype.activateWindow.toString()},
      ${WebDriverClient.prototype.waitUntil.toString()}
    })`, context);
    if (eventuallyFocused) {
      await browser.activateWindow(1_000);
      assert.equal(activations, 2);
      assert(now < 1_000);
    } else {
      await assert.rejects(browser.activateWindow(1_000), /Expected Vauta's window to be active/);
      assert.equal(now, 1_000, "retries must not extend the overall activation deadline");
    }
  }
});

test("failure snapshots distinguish an open invalid editor and bound long text and selections", () => {
  const cell = { dataset: { key: "title", row: "0", value: "Original title" } };
  const input = { tagName: "INPUT", id: "", isConnected: true, value: "x".repeat(1_000_000),
    type: "text", disabled: false, readOnly: false,
    getBoundingClientRect: () => ({x: 10, y: 20, width: 150, height: 44}),
    getClientRects: () => [1],
    closest: selector => selector === "[inert]" ? null : cell,
    getAttribute: name => name === "aria-invalid" ? "true" : null };
  const context = { getComputedStyle: () => ({display: "inline-block", visibility: "visible"}),
    window: { __vautaE2eInteractionEvents: [] }, document: {
    activeElement: input, hasFocus: () => true, visibilityState: "visible",
    querySelector: selector => ({ "td.cell input": input, "#track-count": {textContent: "1 track"},
      "#status": {textContent: "Rejected. ".repeat(100)} }[selector]),
    querySelectorAll: () => Array.from({length: 20}, () => cell),
  } };
  const result = vm.runInNewContext(`(${collectInteractionDiagnostics.toString()})();`, context);
  assert.equal(result.activeElement.cell, "title");
  assert.equal(result.editor.connected, true);
  assert.equal(result.editor.invalid, "true");
  assert.equal(result.editor.disabled, false);
  assert.equal(result.editor.inertAncestor, false);
  assert.equal(result.editor.rect.width, 150);
  assert.equal(result.editor.valueLength, 1_000_000);
  assert.equal(result.editor.value.length, 160);
  assert.equal(result.status.length, 300);
  assert.equal(result.selectedCount, 20);
  assert.equal(result.selectedCells.length, 8);
  assert.equal(result.selectedCells[0].value, "Original title");
});


test("desktop startup waits for a displayed editor or recovery surface and rejects hidden state", async () => {
  for (const mode of ["editor", "recovery"]) {
    let now = 0, checks = 0;
    const states = [
      {mode: null, visibility: "visible", displayed: true},
      {mode, visibility: "hidden", displayed: true},
      {mode, visibility: "visible", displayed: false},
      {mode, visibility: "visible", displayed: true},
    ];
    const context = { Date: {now: () => now}, delay: async ms => { now += ms; }, POLL_INTERVAL_MS,
      execute: async source => {
        const state = states[Math.min(checks++, states.length - 1)];
        return vm.runInNewContext(`(function () {${source}})()`, {
          document: {documentElement: {dataset: {startupMode: state.mode}},
            querySelector: selector => {
              assert.equal(selector, state.mode === "editor" ? "#app-toolbar" : "#startup-recovery");
              return {getClientRects: () => state.displayed ? [1] : []};
            }}, getComputedStyle: () => ({visibility: state.visibility}),
        });
      },
    };
    const browser = vm.runInNewContext(`({executeSync: execute,
      ${WebDriverClient.prototype.waitForStartup.toString()},
      ${WebDriverClient.prototype.waitUntil.toString()}})`, context);
    await browser.waitForStartup(500);
    assert.equal(checks, 4);
    assert.equal(now, 3 * POLL_INTERVAL_MS, "three rejected states, one poll interval each");
    states[3].visibility = "hidden";
    await assert.rejects(browser.waitForStartup(300), /startup surface to be visible.*"visibility":"hidden"/);
    assert.equal(now, 3 * POLL_INTERVAL_MS + 300, "a hidden surface waits out the whole timeout");
  }
});

test("native resize waits for exact content dimensions and diagnoses a resize that never settles", async () => {
  for (const settles of [true, false]) {
    let now = 0, checks = 0;
    const context = { Date: {now: () => now}, delay: async ms => { now += ms; }, POLL_INTERVAL_MS,
      execute: async source => {
        const height = settles && ++checks >= 3 ? 720 : 684;
        return new Promise(resolve => vm.runInNewContext(`(function () {${source}})(done)`, {
          done: resolve, innerWidth: 620, screen: {availHeight: 900},
          window: {__TAURI__: {window: {getCurrentWindow: () => ({
            innerSize: async () => ({width: 2480, height: height * 2}),
            scaleFactor: async () => 2,
          })}}},
        }));
      },
    };
    const browser = vm.runInNewContext(`({executeAsync: execute,
      ${WebDriverClient.prototype.waitForNativeWindowSize.toString()},
      ${WebDriverClient.prototype.waitUntil.toString()}})`, context);
    if (settles) {
      const result = await browser.waitForNativeWindowSize(1240, 720, 500);
      assert.equal(result.height, 720);
      assert.equal(result.width, 1240);
      assert.equal(result.zoom, 2);
      assert.equal(now, 2 * POLL_INTERVAL_MS, "two unsettled sizes, one poll interval each");
      assert.equal(checks, 3);
    } else {
      await assert.rejects(browser.waitForNativeWindowSize(1240, 720, 300),
        /Expected native content size 1240 by 720.*"height":684/);
      assert.equal(now, 300);
    }
  }
});

test("waiting for zoom does not wait for frames that a hidden window never draws", async () => {
  for (const hidden of [true, false]) {
    let frames = 0;
    const page = {
      document: { hidden, documentElement: { dataset: { zoomPercent: "120" } }, addEventListener() {} },
      innerWidth: 1000,
      requestAnimationFrame: callback => { frames += 1; if (!hidden) queueMicrotask(callback); },
      window: { __TAURI__: { window: { getCurrentWindow: () => ({ innerSize: async () => ({ width: 1200 }), scaleFactor: async () => 1 }) } } },
    };
    const client = Object.create(WebDriverClient.prototype);
    client.executeAsync = script => Promise.race([
      new Promise(resolve => vm.runInNewContext(`(function () { ${script} })`, page)(resolve)),
      new Promise((_, reject) => setTimeout(reject, 1_000, new Error("Script execution timed out")).unref()),
    ]);
    await client.waitForZoom(120);
    assert.equal(frames, hidden ? 0 : 2);
  }
});
