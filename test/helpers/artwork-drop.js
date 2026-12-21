import assert from "node:assert/strict";
import { artworkDropTarget, createArtworkDropPreview, installArtworkDrop, resolveArtworkDragCoordinates } from "../../artwork-drop.js";
import { errorPresentation, savedValues } from "../../track-state.js";

export const settle = () => new Promise(resolve => setImmediate(resolve));

// A drop that waits on a promise the test never releases fails instead of hanging the run.
export function within(promise, milliseconds = 2000) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The drop never settled")), milliseconds); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export function dropTrack(id, values = {}) {
  const track = { id, path: `/music/${id}.mp3`, canonicalPath: `/music/${id}.mp3`, filename: `${id}.mp3`, title: "Original", artist: "Artist", coverPath: "", coverKey: "", ...values };
  track.savedValues = savedValues(track);
  return track;
}

function fakeCell(row, key = "coverPath") {
  const classes = new Set();
  return { dataset: { row: String(row), key }, classes, classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
}

export const DROP_FLAGS = ["recovery", "saving", "saveWaiting", "reverting", "renaming"];

// Installs the real module with fakes for everything main.js injects, wired the
// way main.js wires it: the preview comes from createArtworkDropPreview with the
// same target and coordinate callbacks, and `flags` stands in for the five editor
// states that block a drop. Listeners are captured so tests dispatch events.
export function dropHarness({
  platform = "MacIntel", devicePixelRatio = 1, dataset = { zoomPercent: "100", zoomRevision: "0" },
  tracks = [dropTrack(1), dropTrack(2)], listenFails = false,
} = {}) {
  const flags = Object.fromEntries(DROP_FLAGS.map(flag => [flag, false]));
  const isBlocked = ({ ignoreSaveWaiting = false } = {}) =>
    flags.recovery || flags.saving || flags.saveWaiting && !ignoreSaveWaiting || flags.reverting || flags.renaming;
  const session = { tracks: [...tracks], tracksById: new Map(tracks.map(track => [track.id, track])) };
  const log = {
    invokes: [], imports: [], statuses: [], updates: [], preserved: [], registered: [], released: [], renders: 0, admitted: 0,
  };
  const bodyClasses = new Set();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const gridListeners = new Map();
  const listeners = new Map();
  const hits = [];
  const scheduled = new Set();
  const env = {
    hit: null, modalOpen: false, previewTrackId: undefined, commands: new Map(), structureVersion: 0,
    // Replaced by tests that need a full queue or a change between admission and the operation.
    pending: operation => operation(),
    updateResult: true,
  };
  const add = (map, name, handler, options) => {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push({ handler, options });
  };
  const document = {
    hidden: false, documentElement: { dataset: { ...dataset } },
    body: { classList: { toggle(name, enabled) { assert.equal(name, "drop-active"); if (enabled) bodyClasses.add(name); else bodyClasses.delete(name); } } },
    querySelector(selector) { assert.equal(selector, ".modal:not(.hidden)"); return env.modalOpen ? {} : null; },
    elementFromPoint(x, y) { hits.push([x, y]); return env.hit ? { closest: selector => { assert.equal(selector, "td.cell"); return env.hit; } } : null; },
    addEventListener: (name, handler, options) => add(documentListeners, name, handler, options),
  };
  const window = {
    innerWidth: 940, innerHeight: 680, devicePixelRatio,
    addEventListener: (name, handler, options) => add(windowListeners, name, handler, options),
  };
  const navigator = { platform };
  const grid = { addEventListener: (name, handler, options) => add(gridListeners, name, handler, options) };
  const preview = createArtworkDropPreview({
    schedule: callback => { scheduled.add(callback); return callback; },
    cancel: callback => scheduled.delete(callback),
    blocked: isBlocked,
    targetAtPoint: position => document.querySelector(".modal:not(.hidden)") ? null : artworkDropTarget(document, position),
    resolvePosition: position => resolveArtworkDragCoordinates({ document, navigator, window }, position),
  });
  let nativeHandler = null;
  installArtworkDrop({
    preview, document, window, navigator, grid,
    getCurrentWindow: () => ({ onDragDropEvent(handler) { nativeHandler = handler; } }),
    invoke(command, args) {
      log.invokes.push([command, args]);
      const handle = env.commands.get(command);
      if (!handle) return Promise.reject(new Error(`Unexpected invoke ${command}`));
      // Runs now so a test sees the call's effects as soon as the module makes it.
      try { return Promise.resolve(handle(args)); } catch (error) { return Promise.reject(error); }
    },
    listenWithRetry(name, handler) {
      listeners.set(name, handler);
      return listenFails ? Promise.reject(new Error("no events")) : Promise.resolve();
    },
    status: text => log.statuses.push(text),
    statusError: (fallback, error) => log.statuses.push(errorPresentation(error, fallback).message),
    addPaths: paths => log.imports.push([...paths]),
    runPendingEdit: operation => { log.admitted += 1; return env.pending(operation); },
    isBlocked, getSession: () => session, getTrackStructureVersion: () => env.structureVersion,
    registerActiveTempCoverPath: path => { log.registered.push(path); return path; },
    releaseActiveTempCoverPath: (path, discard) => log.released.push([path, discard]),
    preserveOriginalCovers: async covered => { log.preserved.push(covered.map(track => track.id)); },
    updateTracks: updates => { log.updates.push(updates.map(({ track, values }) => [track.id, values])); return env.updateResult; },
    render: () => { log.renders += 1; },
    previewDropTrackId: () => env.previewTrackId,
  });
  return {
    flags, session, env, log, document, window, bodyClasses, preview, scheduled, hits,
    cells: [fakeCell(0), fakeCell(1)], fakeCell,
    native: event => nativeHandler({ payload: event }),
    hasNativeHandler: () => nativeHandler !== null,
    listeners, documentListeners, windowListeners, gridListeners,
    handlers: (map, name) => (map.get(name) ?? []).map(entry => entry.handler),
    // Runs every listener for the event and returns what they returned, as the browser would ignore it.
    dispatch(map, name, event) { return (map.get(name) ?? []).map(entry => entry.handler(event)); },
    dispatchDocument(name, event) { return this.dispatch(documentListeners, name, event); },
    flushPreview() { for (const callback of [...scheduled]) { scheduled.delete(callback); callback(); } },
    // A Finder-style browser drop. `target` is the element the browser reports as the drop target.
    macDrop({ names = ["cover.png"], target = null } = {}) {
      const event = {
        prevented: 0, preventDefault() { this.prevented += 1; },
        target: { closest: () => target }, dataTransfer: { files: names.map(name => ({ name })) },
      };
      return { event, results: this.dispatchDocument("drop", event) };
    },
    invokeCommands: () => log.invokes.map(([command]) => command),
  };
}
