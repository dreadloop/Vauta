import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as trackState from "../track-state.js";

const source = await readFile(new URL("../formatter.js", import.meta.url), "utf8");

function node() {
  const classes = new Set();
  return {
    textContent: "", title: "", children: [], style: {}, value: "{Artist} - {Title}",
    scrollTop: 0, clientHeight: 480, attributes: {}, dataset: {}, isConnected: true,
    classList: {
      add: value => classes.add(value), remove: value => classes.delete(value),
      contains: value => classes.has(value),
      toggle(value, force) { if (force) classes.add(value); else classes.delete(value); },
    },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener() {}, focus() {}, setSelectionRange() {},
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  };
}

function formatter(invoke) {
  const nodes = new Map();
  const listeners = new Map();
  const createNode = () => {
    const element = node();
    element.focus = () => { document.activeElement = element; };
    return element;
  };
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, createNode());
    return nodes.get(selector);
  };
  const document = { querySelector: $, querySelectorAll(selector) {
    if (selector !== ".row-details") return [];
    const visit = element => [element, ...element.children.flatMap(visit)];
    return visit($("#result-rows")).filter(element => element.dataset.detailPath && element.isConnected);
  }, createElement: createNode,
    addEventListener(name, handler) { listeners.set(name, handler); }, body: node(), activeElement: null };
  $("#warning-modal").classList.add("hidden");
  $("#error-details-modal").classList.add("hidden");
  const appWindow = { onCloseRequested() {}, onDragDropEvent() {} };
  const zoomOptions = {};
  const context = vm.createContext({
    ...trackState, document,
    window: { __TAURI__: { core: { invoke }, event: { listen() {} }, window: { getCurrentWindow: () => appWindow } } },
    navigator: { platform: "MacIntel" }, crypto: { randomUUID: () => "job" },
    ResizeObserver: class { observe() {} }, requestAnimationFrame: () => 1,
    setTimeout, clearTimeout, installZoomControls: async options => { Object.assign(zoomOptions, options); },
  });
  vm.runInContext(source.replace(/^import .*;\n/gm, "") + "\nthis.formatterState = state; this.publishStatus = setStatus; this.review = reviewNames; this.filter = applyFilter; this.render = renderRows;", context);
  return { $, document, state: context.formatterState, publishStatus: context.publishStatus, review: context.review, filter: context.filter, render: context.render, zoomError: zoomOptions.onError,
    key(key, shiftKey = false) {
      const event = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
      listeners.get("keydown")(event);
      return event;
    } };
}

function preview(entries) {
  return { planId: "plan", entries, readyCount: entries.filter(entry => entry.status === "ready").length,
    failedCount: entries.filter(entry => entry.status === "failed").length, limitReached: false };
}

const ready = { sourcePath: "/fixture/song.mp3", currentFilename: "song.mp3",
  proposedFilename: "Artist - Title.mp3", status: "ready", reason: "" };

test("formatter planning errors retain diagnostics and clear them when status changes", async () => {
  for (const error of [new Error("dependency rejected the operation"),
    { message: "Could not read the selected folder: access denied" }]) {
    const ui = formatter(async () => { throw error; });
    await ui.review();
    const expected = trackState.errorPresentation(error, "Could not review filenames.");
    assert.equal(ui.$("#operation-status").textContent, expected.message);
    assert.equal(ui.$("#operation-status").title, expected.detail);
    assert.equal(ui.$("#show-error-details").classList.contains("hidden"), false);
    assert.equal(ui.$("#rename-files").disabled, true);
    assert.equal(ui.state.planning, false);
    assert.equal(ui.state.preview, null);
    ui.publishStatus("Review complete.");
    assert.equal(ui.$("#operation-status").title, "");
    assert.equal(ui.$("#show-error-details").classList.contains("hidden"), true);
  }
});

test("formatter rows keep native guidance visible with accessible full diagnostics", async () => {
  const reasons = ["Could not read tags: parser rejected a frame", "Unknown field '{Year}'. Use Artist, Title, or Album",
    "Already formatted", "The source file changed after review. Review filenames again."];
  const entries = reasons.map((reason, index) => ({ ...ready, sourcePath: `/fixture/${index}.mp3`,
    status: reason === "Already formatted" ? "unchanged" : "failed", reason,
    proposedFilename: index % 2 ? "" : ready.proposedFilename }));
  const ui = formatter(async () => preview(entries));
  await ui.review();
  ui.filter("all");
  const rows = ui.$("#result-rows").children;
  assert.equal(rows.length, entries.length);
  for (const [index, entry] of entries.entries()) {
    const row = rows[index];
    const [status, , proposal] = row.children;
    assert.equal(row.attributes.role, "row");
    assert.equal(status.attributes.role, "cell");
    assert.equal(status.textContent, entry.status === "unchanged" ? "Unchanged" : "Problem");
    assert.equal(proposal.attributes.role, "cell");
    assert.equal(proposal.title, entry.reason);
    let displayedReason;
    if (entry.status === "unchanged") {
      assert.equal(proposal.children.some(child => child.type === "button"), false);
      displayedReason = proposal.children.at(-1).textContent;
    } else {
      const details = proposal.children.at(-1);
      assert.equal(details.textContent, "Details");
      assert.equal(details.type, "button");
      assert.equal(details.attributes["aria-label"], `Details for ${entry.currentFilename}`);
      details.onclick();
      assert.equal(ui.$("#error-details-title").textContent, "File details");
      assert.equal(ui.$("#error-details-file").textContent, entry.sourcePath);
      assert.equal(ui.$("#error-details-text").textContent, entry.reason);
      ui.key("Escape");
      assert.equal(ui.document.activeElement, details);
      displayedReason = proposal.children.at(-2).textContent;
    }
    assert.match(displayedReason, new RegExp(entry.reason.split(": ", 1)[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    if (entry.reason.includes(": ")) assert.doesNotMatch(displayedReason, /parser rejected a frame/);
  }
});

test("formatter diagnostic dialog contains keyboard focus and returns it on dismissal", () => {
  const ui = formatter(async () => {});
  const diagnostic = "Could not read tags: <not markup> & parser details\n" + "x".repeat(20_000);
  ui.publishStatus("Could not read tags.", diagnostic);
  ui.$("#show-error-details").onclick();
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), false);
  assert.equal(ui.$("#formatter-app").inert, true);
  assert.equal(ui.$("#error-details-text").textContent, diagnostic.slice(0, 16_384));
  assert.equal(ui.$("#error-details-text").children.length, 0);
  assert.equal(ui.document.activeElement, ui.$("#close-error-details"));
  assert.equal(ui.key("Tab").prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#error-details-text"));
  assert.equal(ui.key("Tab", true).prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#close-error-details"));
  assert.equal(ui.key("Escape").prevented, true);
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), true);
  assert.equal(ui.$("#formatter-app").inert, false);
  assert.equal(ui.document.activeElement, ui.$("#show-error-details"));
  assert.equal(ui.$("#error-details-text").textContent, "");
});

test("formatter clears an open stale status diagnostic and handles a recycled row origin", async () => {
  const ui = formatter(async () => preview([{ ...ready, status: "failed", reason: "Could not read tags: parser detail" }]));
  ui.publishStatus("Could not read tags.", "Could not read tags: stale detail");
  ui.$("#show-error-details").onclick();
  ui.publishStatus("Review complete.");
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), true);
  assert.equal(ui.$("#error-details-text").textContent, "");
  assert.equal(ui.document.activeElement, ui.$("#result-scroll"));
  await ui.review();
  const details = ui.$("#result-rows").children[0].children[2].children.at(-1);
  details.onclick();
  details.isConnected = false;
  ui.filter("failed");
  const replacement = ui.$("#result-rows").children[0].children[2].children.at(-1);
  ui.$("#close-error-details").onclick();
  assert.equal(ui.document.activeElement, replacement, "Return to the same file after its row is recycled");
  ui.filter("failed");
  const rendered = ui.$("#result-rows").children[0].children[2].children.at(-1);
  assert.equal(ui.document.activeElement, rendered, "A pending render preserves focused file identity");
  rendered.onclick();
  rendered.isConnected = false;
  ui.filter("ready");
  ui.$("#close-error-details").onclick();
  assert.equal(ui.document.activeElement, ui.$("#result-scroll"), "Use the result list when that file is no longer mounted");
});

test("renamed rows keep their accessible status without a duplicate success reason", async () => {
  const ui = formatter(async command => command === "plan_filename_renames" ? preview([ready])
    : { renamed: [{ oldPath: ready.sourcePath, newPath: "/fixture/Artist - Title.mp3" }], failed: [] });
  await ui.review();
  await ui.$("#rename-files").onclick();
  assert.equal(ui.$("#operation-status").textContent, "Files renamed successfully.");
  const [status, , proposal] = ui.$("#result-rows").children[0].children;
  assert.equal(status.attributes.role, "cell");
  assert.equal(status.textContent, "Renamed");
  assert.equal(proposal.children.length, 1);
  assert.equal(proposal.children[0].textContent, ready.proposedFilename);
  assert.equal(proposal.title, "");
});

test("problem-file selection requires a fresh review and never applies automatically", async () => {
  const calls = [];
  const ui = formatter(async command => {
    calls.push(command);
    return preview([{ ...ready, status: "failed", reason: "The filename is reserved." }]);
  });
  await ui.review();
  ui.$("#retry-problems").onclick();
  assert.deepEqual(Array.from(ui.state.sources), [ready.sourcePath]);
  assert.equal(ui.state.preview, null);
  assert.equal(ui.$("#rename-files").disabled, true);
  assert.equal(ui.$("#operation-status").textContent, "Problem files selected. Choose Review filenames.");
  assert.deepEqual(calls, ["plan_filename_renames"]);
});

test("formatter zoom errors preserve the shared diagnostic argument", () => {
  const ui = formatter(async () => {});
  ui.zoomError("Could not change zoom.", "Could not change zoom: native window unavailable");
  assert.equal(ui.$("#operation-status").textContent, "Could not change zoom.");
  assert.equal(ui.$("#operation-status").title, "Could not change zoom: native window unavailable");
});


test("unchanged formatter layout notifications preserve mounted Details controls", async () => {
  const ui = formatter(async () => preview([{ ...ready, status: "failed", reason: "The filename is reserved." }]));
  await ui.review();
  const button = ui.$("#result-rows").children[0].children[2].children.at(-1);
  button.focus();
  ui.render();
  ui.$("#result-scroll").clientHeight += 1;
  ui.render();
  assert.equal(ui.$("#result-rows").children[0].children[2].children.at(-1), button);
  assert.equal(ui.document.activeElement, button);
  button.onclick();
  assert.equal(ui.$("#error-details-text").textContent, "The filename is reserved.");
});
