import assert from "node:assert/strict";
import { installStartupOpen } from "../../startup-open.js";
import { errorPresentation } from "../../track-state.js";

export const settle = () => new Promise(resolve => setImmediate(resolve));

export function fakeElement() {
  const children = [];
  const attributes = new Map();
  const classes = new Set();
  return {
    dataset: {}, textContent: "", title: "", disabled: false, focused: 0, children, attributes,
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    setAttribute(name, value) { attributes.set(name, value); },
    removeAttribute(name) { attributes.delete(name); },
    append(item) { children.push(item); },
    replaceChildren(...items) { children.splice(0, children.length, ...items); },
    querySelector(selector) {
      assert.equal(selector, "[data-action-error]");
      const match = children.find(child => child.dataset.actionError);
      return match ? { remove() { children.splice(children.indexOf(match), 1); } } : null;
    },
    focus() { this.focused += 1; },
  };
}

// Installs the module with fakes for everything main.js would inject. The
// recovery flag lives in `flags`, as it lives in main.js, so tests can also
// change it the way another part of the editor would.
export function startupOpenHarness({
  flags = { blocked: true, renameInProgress: false }, maxSessionTracks = 50_000, bootstrapRecovery,
  invoke: handleInvoke = async command => (command === "take_pending_open_paths" ? [] : undefined),
  addPaths: customAddPaths, listenReady = {},
} = {}) {
  const handlers = new Map();
  const windowHandlers = new Map();
  const invokes = [];
  const imports = [];
  const handleAddPaths = customAddPaths ?? (async paths => { imports.push([...paths]); return true; });
  const scheduled = [];
  const events = [];
  const modals = [fakeElement(), fakeElement()];
  const elements = {
    recovery: fakeElement(), summary: fakeElement(), directory: fakeElement(), issues: fakeElement(),
    retry: fakeElement(), showFiles: fakeElement(), copyDetails: fakeElement(), quit: fakeElement(),
    closeSave: fakeElement(), openDirectory: fakeElement(),
  };
  const document = {
    documentElement: { dataset: {} },
    createElement: () => fakeElement(),
    querySelectorAll(selector) {
      assert.equal(selector, ".modal:not(.hidden)");
      return modals.filter(modal => !modal.classList.contains("hidden"));
    },
  };
  const window = {
    __VAUTA_STARTUP_RECOVERY__: bootstrapRecovery,
    addEventListener(name, handler, options) { windowHandlers.set(name, { handler, options }); },
  };
  let statusText = "";
  const status = text => { statusText = text; };
  const requestClose = () => {};
  const deps = {
    invoke: async (command, args) => { invokes.push([command, args]); return handleInvoke(command, args); },
    listenWithRetry(name, handler) { handlers.set(name, handler); return listenReady[name] ?? Promise.resolve(); },
    document, window, elements, status,
    statusError: (fallback, error) => status(errorPresentation(error, fallback).message),
    statusText: () => statusText,
    addPaths: handleAddPaths,
    scheduleUiCallback: callback => scheduled.push(callback),
    requestClose, maxSessionTracks,
    trackLoadProgressReady: listenReady["track-load-progress"] ?? Promise.resolve(),
    isRecoveryBlocked: () => flags.blocked,
    setRecoveryBlocked: value => { flags.blocked = value; events.push(["blocked", value]); },
    isFilenameRenameInProgress: () => flags.renameInProgress,
    cancelArtworkDrag: () => events.push(["cancelArtworkDrag"]),
    releaseEditorPrompts: () => events.push(["releaseEditorPrompts", modals.map(modal => modal.classList.contains("hidden"))]),
  };
  const api = installStartupOpen(deps);
  return {
    api, flags, elements, document, window, modals, invokes, imports, scheduled, events, requestClose, deps,
    status: () => statusText,
    documentMode: () => document.documentElement.dataset.startupMode,
    setInvoke: handler => { handleInvoke = handler; },
    fire: (name, payload) => handlers.get(name)({ payload }),
    registered: () => [...handlers.keys()],
    windowHandler: name => windowHandlers.get(name),
    commands: () => invokes.map(([command]) => command),
  };
}
