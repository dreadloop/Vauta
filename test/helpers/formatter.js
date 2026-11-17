import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as trackState from "../../track-state.js";

const source = await readFile(new URL("../../formatter.js", import.meta.url), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

export function createFormatterHarness(invoke) {
  const nodes = new Map(), documentListeners = new Map(), nativeListeners = new Map();
  const timers = new Map(), calls = [];
  const storage = new Map(), windowListeners = new Map(), systemTheme = { matches: false, listeners: [] };
  let storageReadsFail = false;
  let now = 0, sequence = 0, document;
  const visit = element => [element, ...element.children.flatMap(visit)];
  const connect = (element, connected) => visit(element).forEach(child => { child.isConnected = connected; });
  const createNode = () => {
    const classes = new Set(), listeners = new Map();
    let text = "";
    const element = {
      title: "", children: [], style: {}, value: "", disabled: false,
      scrollTop: 0, clientHeight: 480, offsetParent: {}, attributes: {}, dataset: {}, isConnected: true,
      classList: {
        add: value => classes.add(value), remove: value => classes.delete(value),
        contains: value => classes.has(value),
        toggle(value, force = !classes.has(value)) { if (force) classes.add(value); else classes.delete(value); return force; },
      },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(name, handler) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler); },
      dispatch(name, event = {}) {
        event.type ??= name;
        event.target ??= this;
        for (const handler of listeners.get(name) || []) handler(event);
        return this[`on${name}`]?.(event);
      },
      focus() { document.activeElement = this; },
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
      getBoundingClientRect() { return { left: 40, bottom: 80, width: 160, height: 36 }; },
      append(...children) { this.children.push(...children); children.forEach(child => connect(child, this.isConnected)); },
      replaceChildren(...children) {
        this.children.forEach(child => connect(child, false));
        this.children = children;
        children.forEach(child => connect(child, this.isConnected));
      },
    };
    Object.defineProperties(element, {
      className: { get: () => [...classes].join(" "), set(value) { classes.clear(); value.split(/\s+/).filter(Boolean).forEach(name => classes.add(name)); } },
      textContent: { get: () => text, set(value) { text = value; element.replaceChildren(); } },
    });
    return element;
  };
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, createNode());
    return nodes.get(selector);
  };
  const fields = ["Artist", "Title", "Album"].map(field => Object.assign(createNode(), { dataset: { field } }));
  const filters = ["all", "ready", "unchanged", "failed"].map(filter => Object.assign(createNode(), { dataset: { filter } }));
  document = {
    querySelector: $, querySelectorAll(selector) {
      if (selector === "[data-field]") return fields;
      if (selector === "[data-filter]") return filters;
      const mounted = visit($("#result-rows")).filter(element => element.isConnected);
      const action = /^\[data-row-action="(.*)"\]$/.exec(selector)?.[1];
      if (action) return mounted.filter(element => element.dataset.rowAction === action);
      if (selector.startsWith(".")) return mounted.filter(element => element.classList.contains(selector.slice(1)));
      throw new Error(`Unsupported test selector: ${selector}`);
    },
    createElement: createNode, createElementNS: (_namespace, tag) => createNode(tag), body: createNode(), documentElement: createNode(), activeElement: null,
    addEventListener(name, handler) { if (!documentListeners.has(name)) documentListeners.set(name, []); documentListeners.get(name).push(handler); },
  };
  for (const selector of ["#warning-modal", "#error-details-modal", "#row-context-menu"]) $(selector).classList.add("hidden");
  $("#filename-scheme").value = "{Artist} - {Title}";
  const fakeTimeout = (callback, delay = 0) => { const id = ++sequence; timers.set(id, { callback, due: now + delay }); return id; };
  const clearTimeout = id => timers.delete(id);
  const appWindow = { onCloseRequested(handler) { nativeListeners.set("close", handler); }, onDragDropEvent(handler) { nativeListeners.set("drop", handler); } };
  const zoomOptions = {};
  const context = vm.createContext({
    ...trackState, document,
    window: { innerWidth: 940, innerHeight: 680, __TAURI__: {
      core: { invoke(command, args) { calls.push({ command, args: structuredClone(args) }); return Promise.resolve().then(() => invoke(command, args)); } },
      event: { listen(name, handler) { nativeListeners.set(name, handler); } },
      window: { getCurrentWindow: () => appWindow },
    },
      addEventListener(name, handler) { if (!windowListeners.has(name)) windowListeners.set(name, []); windowListeners.get(name).push(handler); },
      matchMedia: () => ({
        get matches() { return systemTheme.matches; },
        addEventListener(name, handler) { if (name === "change") systemTheme.listeners.push(handler); },
      }),
    },
    localStorage: {
      getItem(key) { if (storageReadsFail) throw new Error("storage unavailable"); return storage.get(key) ?? null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); },
    },
    navigator: { platform: "MacIntel" }, crypto: { randomUUID: () => `job-${++sequence}` },
    ResizeObserver: class { observe() {} }, requestAnimationFrame: callback => fakeTimeout(callback),
    setTimeout: fakeTimeout, clearTimeout,
    installZoomControls: async options => { Object.assign(zoomOptions, options); },
  });
  vm.runInContext(source.replace(/^import .*;\n/gm, "") +
    "\nthis.api = { state, setStatus, addSources, removeSource, applyFilter, renderRows };", context);
  async function advance(milliseconds) {
    const until = now + milliseconds;
    for (let count = 0; ; count++) {
      assert.ok(count < 100, "The formatter should not endlessly schedule timers");
      const next = [...timers].filter(([, timer]) => timer.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      now = next[1].due;
      timers.delete(next[0]);
      next[1].callback();
      await flush();
    }
    now = until;
    await flush();
  }
  return { $, document, calls, fields, state: context.api.state,
    theme: {
      documentElement: document.documentElement,
      failStorageReads(value) { storageReadsFail = value; },
      setSystemDark(matches) {
        systemTheme.matches = matches;
        for (const handler of systemTheme.listeners) handler({ matches });
      },
      // Stands in for the main window writing localStorage, which fires a storage event in this window.
      writeStorage(key, value) {
        if (value === null) storage.delete(key); else storage.set(key, value);
        for (const handler of windowListeners.get("storage") || []) handler({ key, newValue: value });
      },
    },
    publishStatus: context.api.setStatus, add: context.api.addSources, remove: context.api.removeSource,
    filter: context.api.applyFilter, render: context.api.renderRows, zoomError: zoomOptions.onError,
    advance, flush,
    async drain() {
      for (let count = 0; count < 100; count++) {
        await flush();
        if (!timers.size) {
          assert.equal(context.api.state.processing, false, "Resolve pending native jobs before draining");
          return;
        }
        await advance(Math.max(0, Math.min(...[...timers.values()].map(timer => timer.due)) - now));
      }
      assert.fail("The formatter did not settle");
    },
    pattern(value) { $("#filename-scheme").value = value; $("#filename-scheme").dispatch("input"); },
    key(key, shiftKey = false) {
      const event = { key, shiftKey, prevented: false, preventDefault() { this.prevented = true; } };
      for (const handler of documentListeners.get("keydown") || []) handler(event);
      return event;
    },
  };
}
