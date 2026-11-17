import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as trackState from "../../track-state.js";
import { sourceSection } from "./source-section.js";

const main = await readFile(new URL("../../main.js", import.meta.url), "utf8");

export const settle = () => new Promise(resolve => setImmediate(resolve));

function createElement(selector = "") {
  const classes = new Set();
  const element = {
    selector, children: [], textContent: "", className: "", title: "", onclick: null,
    classList: {
      add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
      toggle(name, force = !classes.has(name)) { if (force) classes.add(name); else classes.delete(name); return force; },
    },
    append(...items) { element.children.push(...items); },
    replaceChildren(...items) { element.children = items; },
    addEventListener(name, handler) { (element.listeners[name] ||= []).push(handler); },
    listeners: {},
  };
  return element;
}

export function track(path, overrides = {}) {
  const filename = path.split("/").at(-1);
  return { path, filename, title: filename, hasArtwork: false, tagError: "", ...overrides };
}

// Runs the shipped import-progress code from main.js (appendTracks, the progress
// listener and its flush, the status builders, and the Import details dialog)
// against fakes. The slices stay in main.js because they share its selection,
// sort, and render state. Anything the code should not touch throws, so a call
// to clearSelection or requestAnimationFrame fails the test.
export function importProgressHarness({ sort = { column: null, direction: 0 }, existing = [] } = {}) {
  const elements = new Map();
  const handlers = new Map();
  const events = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, createElement(selector));
    return elements.get(selector);
  };
  const document = { createElement: () => createElement(), addEventListener: (name, handler) => events.push(["documentListener", name, handler]) };
  const state = {
    tracks: [], tracksById: new Map(), rowsByTrackId: new Map(), trackPaths: new Set(),
    nextTrackId: 1, nextOriginalIndex: 1, sort, loadingJobs: new Map(),
  };
  const forbidden = name => () => { throw new Error(`${name} must not run for background import arrivals`); };
  const context = vm.createContext({
    ...trackState, state, document, console, queueMicrotask,
    requestAnimationFrame: forbidden("requestAnimationFrame"),
    clearSelection: forbidden("clearSelection"), cancelSelectionDrag: forbidden("cancelSelectionDrag"),
    MAX_SESSION_TRACKS: 50_000, MAX_IMPORT_ISSUE_DETAILS: 100,
    emptyImportIssueCounts: () => ({ unsupported: 0, duplicate: 0, access: 0, tagRead: 0 }),
    importIssueReport: null, statusErrorReport: null, importDetailsButton: element("#import-details"),
    importDetailsModal: element("#import-details-modal"),
    $: element,
    trackStructureVersion: 0, selectionControlsCacheValid: true, selectionAnchor: null, activeCell: null,
    lastCellPointerDown: null, selectionRect: null,
    compareTracks: (a, b) => a.path.localeCompare(b.path),
    sessionTextBudget: { admit: () => null },
    filenameContentWidthCache: { append() {} },
    dirtyCounter: { bump() { events.push(["dirtyBump"]); } },
    targetForTrackId: () => null, invalidateSelectionBounds() {},
    find: { refreshResults: options => events.push(["findRefresh", options]) },
    applyColumnWidths() {}, render: () => events.push(["render"]),
    startupOpen: { drainDeferredOpenPaths: async () => {} },
    status: text => events.push(["status", text]),
    showModal: (modal, returnTo) => events.push(["showModal", modal.selector, returnTo?.selector]),
    hideModal: modal => events.push(["hideModal", modal.selector]),
    listenWithRetry: (name, handler) => { handlers.set(name, handler); return Promise.resolve(); },
    rebuildTrackIndexes: options => {
      events.push(["rebuildTrackIndexes", options]);
      trackState.rebuildTrackIndexes(state.tracks, state.tracksById, state.rowsByTrackId);
    },
  });
  const run = code => vm.runInContext(code, context);
  run(sourceSection(main, "function statusWithImportIssues(", "let modalReturnFocus"));
  run(sourceSection(main, "function appendErrorDetail(", "async function listenWithRetry"));
  run(sourceSection(main, "function appendTracks(incoming)", "async function addPaths"));
  run(sourceSection(main, "const pendingLoadProgress", "const importDetailsModal"));
  run(sourceSection(main, "function importIssueListItem(issue)", '$("#close-import-details").onclick'));

  if (existing.length) {
    run("appendTracks")(existing);
    events.length = 0;
  }
  const jobs = {
    start(jobId = "job") {
      state.loadingJobs.set(jobId, { loaded: 0, issueCounts: context.emptyImportIssueCounts(), localIssues: [] });
      return jobId;
    },
  };
  return {
    context, state, events, element, jobs, run,
    progress(payload) { handlers.get("track-load-progress")({ payload }); },
    statuses: () => events.filter(event => event[0] === "status").map(event => event[1]),
    openDetails() { context.importDetailsButton.onclick(); },
    report: () => (context.importIssueReport ? JSON.parse(JSON.stringify(context.importIssueReport)) : null),
  };
}

// The real status() from main.js, which also drops any open import or error report.
export function statusHarness() {
  const statusEl = { textContent: "", title: "", dataset: {} };
  const importDetailsButton = createElement("#import-details");
  const context = vm.createContext({
    statusEl, importDetailsButton, importIssueReport: { counts: {}, issues: [] }, statusErrorReport: { message: "m", detail: "d" },
  });
  vm.runInContext(sourceSection(main, "const status = (text, tone = \"\") => {", "function statusError("), context);
  return {
    statusEl, importDetailsButton,
    status: (...args) => vm.runInContext("status", context)(...args),
    reports: () => [vm.runInContext("importIssueReport", context), vm.runInContext("statusErrorReport", context)],
  };
}
