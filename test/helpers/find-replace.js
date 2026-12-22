import assert from "node:assert/strict";
import { installFindReplace } from "../../find-replace.js";
import { applyTrackChange, rebuildTrackIndexes, trackTarget } from "../../track-state.js";
import { createFakeDom, fakeElement, menuItem } from "./fake-dom.js";

export const searchableFields = ["title", "artist", "album", "filename"];

export function makeTrack(id, values = {}) {
  return { id, path: `/music/${id}.mp3`, filename: `${id}.mp3`, title: "", artist: "", album: "", coverPath: "", coverKey: "", ...values };
}

// Find and Replace with fakes for what main.js injects. The fake applyAction
// applies a patch with the real applyTrackChange and refreshes Find the way
// main.js does, so a replacement is visible in the next scan. Nothing here
// waits: every callback runs synchronously, and animation frames run only when
// a test steps them.
export function findHarness({ tracks = [], fields = searchableFields, mountedRows = null } = {}) {
  const dom = createFakeDom();
  dom.document.body = fakeElement(dom, { name: "body" });
  dom.document.createElement = tag => {
    assert(tag === "option" || tag === "mark", `Unexpected element ${tag}`);
    return { tagName: tag.toUpperCase(), className: "", textContent: "" };
  };
  const inToolbar = [".find-toolbar"];
  const element = (name, options = {}) => fakeElement(dom, { name, within: inToolbar, ...options });
  const findItem = menuItem(dom, "find-item", { within: inToolbar });
  const replaceItem = menuItem(dom, "replace-item", { within: inToolbar });
  const replaceCurrentLabel = { textContent: "Replace and next" };
  const spanLabel = { textContent: "Replace all" };
  const elements = {
    findAction: element("find-action"),
    findMenuAction: element("find-menu-action"),
    findMenu: fakeElement(dom, {
      name: "find-menu", hidden: true, items: [findItem, replaceItem],
      selectors: new Map([['[data-find-mode="find"]', findItem], ['[data-find-mode="replace"]', replaceItem]]),
    }),
    findBar: fakeElement(dom, { name: "find-bar", hidden: true }),
    findQuery: fakeElement(dom, { name: "find-query" }),
    findResults: fakeElement(dom, { name: "find-results" }),
    findPrevious: fakeElement(dom, { name: "find-previous", disabled: true }),
    findNext: fakeElement(dom, { name: "find-next", disabled: true }),
    findField: fakeElement(dom, { name: "find-field" }),
    findMatchCase: fakeElement(dom, { name: "find-match-case" }),
    findEmpty: fakeElement(dom, { name: "find-empty" }),
    replaceQuery: fakeElement(dom, { name: "replace-query" }),
    replaceLabel: fakeElement(dom, { name: "replace-label" }),
    replaceCurrent: fakeElement(dom, {
      name: "replace-current", disabled: true, selectors: new Map([["span", replaceCurrentLabel]]),
    }),
    replaceAll: fakeElement(dom, { name: "replace-all", disabled: true, selectors: new Map([["span", spanLabel]]) }),
    replaceRow: fakeElement(dom, { name: "replace-row", hidden: true }),
    toggleReplace: fakeElement(dom, { name: "toggle-replace" }),
    closeButton: fakeElement(dom, { name: "close-find" }),
    replaceUndoModal: fakeElement(dom, { name: "replace-undo-modal", hidden: true }),
    replaceUndoWarning: fakeElement(dom, { name: "replace-undo-warning" }),
    cancelReplaceWithoutUndo: fakeElement(dom, { name: "cancel-replace" }),
    confirmReplaceWithoutUndo: fakeElement(dom, { name: "confirm-replace" }),
    grid: fakeElement(dom, { name: "grid" }),
  };
  elements.replaceLabel.textContent = "Replace";
  elements.replaceQuery.placeholder = "Replacement text";
  const state = { tracks, tracksById: new Map(), rowsByTrackId: new Map(), undo: [], redo: [], selected: Object.freeze({ sentinel: true }) };
  const selectedBefore = state.selected;
  rebuildTrackIndexes(state.tracks, state.tracksById, state.rowsByTrackId);
  const env = { busy: false, searchable: fields, centered: false, applyResult: true, mountedRows };
  const log = { renders: 0, controls: 0, statuses: [], errors: [], records: [], applied: [], cleared: 0, modals: [], revealed: [], centered: [], closedTools: 0, order: [] };
  // Mounted cells for every track and field unless a test narrows the rows.
  const cells = new Map();
  const mounted = () => (env.mountedRows ?? state.tracks.map(track => track.id));
  function mountCells() {
    cells.clear();
    for (const trackId of mounted()) {
      const track = state.tracksById.get(trackId);
      // Like main.js, a text cell carries its displayed value in data-value.
      cells.set(trackId, new Map(fields.map(key => {
        const value = key === "filename" ? String(track?.filename ?? "").replace(/\.[^.]+$/, "") : String(track?.[key] ?? "");
        const cell = fakeElement(dom, { name: `cell-${trackId}-${key}`, dataset: { key, value } });
        // As in the DOM, setting text drops child elements and new children replace the text.
        let text = value;
        Object.defineProperty(cell, "textContent", { get: () => text, set(next) { text = next; cell.children = []; } });
        cell.replaceChildren = (...children) => { cell.children = children; text = children.map(part => (typeof part === "string" ? part : part.textContent)).join(""); };
        return [key, cell];
      })));
    }
  }
  mountCells();
  let find;
  find = installFindReplace({
    document: dom.document, window: dom.window, elements, state,
    isBusy: () => env.busy,
    searchableFields: () => env.searchable,
    forEachRenderedCell(visit) {
      cells.forEach((row, trackId) => row.forEach((cell, key) => visit(cell, trackId, key)));
    },
    targetForTrackId: (id, key) => trackTarget(state.tracks, id, key, state.rowsByTrackId),
    centerRow(row) {
      log.centered.push(row);
      return env.centered;
    },
    revealField: key => log.revealed.push(key),
    render: () => { log.renders += 1; log.order.push("render"); },
    applyAction(action, forward) {
      log.order.push("applyAction");
      if (!env.applyResult) return false;
      for (const change of action.changes) {
        applyTrackChange(state.tracksById.get(change.id), change, forward);
        find.invalidateSearchText(change.id);
      }
      log.applied.push([action, forward]);
      find.refreshResults({ preserveViewport: true, reveal: false });
      return true;
    },
    record(action) {
      log.order.push("record");
      state.undo.push(action);
      log.records.push(action);
    },
    clearHistory() {
      log.order.push("clearHistory");
      log.cleared += 1;
      state.undo = [];
      state.redo = [];
    },
    updateControls: () => { log.controls += 1; },
    status: text => log.statuses.push(text),
    statusError: (fallback, error) => log.errors.push([fallback, String(error)]),
    showModal(modal) {
      log.modals.push("show");
      dom.document.modalOpen = true;
      dom.document.openModal = modal;
      modal.classes.delete("hidden");
    },
    hideModal(modal) {
      log.modals.push("hide");
      dom.document.modalOpen = false;
      dom.document.openModal = null;
      modal.classes.add("hidden");
    },
    closeToolsMenu: () => { log.closedTools += 1; },
  });
  const { findQuery, replaceQuery } = elements;
  return {
    dom, elements, state, env, log, find, cells, spanLabel, mountCells,
    selectionUntouched: () => state.selected === selectedBefore,
    results: () => elements.findResults.textContent,
    cellClasses: (trackId, key) => [...cells.get(trackId).get(key).classes].sort(),
    // A cell's content as text pieces, with marked text in brackets.
    cellMarks(trackId, key) {
      const cell = cells.get(trackId).get(key);
      return cell.children.length ? cell.children.map(part => (typeof part === "string" ? part : `[${part.textContent}]`)).join("") : cell.textContent;
    },
    // Typing sets the value, then fires the input listener like the webview.
    type(input, value) {
      input.value = value;
      input.emit("input", { target: input });
    },
    typeQuery(value) { this.type(findQuery, value); },
    typeReplacement(value) { this.type(replaceQuery, value); },
    openFind(options) {
      find.open(options);
      return this;
    },
    key(input, key, extra = {}) {
      const event = { key, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...extra };
      input.emit("keydown", event);
      return event;
    },
    documentKey(key, extra = {}) {
      const event = { key, prevented: false, defaultPrevented: false, preventDefault() { this.prevented = true; this.defaultPrevented = true; }, ...extra };
      dom.fireDocument("keydown", event);
      return event;
    },
    current: () => (find.state.currentIndex >= 0 ? find.state.matches[find.state.currentIndex] : null),
  };
}
