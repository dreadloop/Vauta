import assert from "node:assert/strict";

const ENABLED_ITEMS = '[role="menuitem"]:not(.hidden):not([disabled])';

// A document, window, and elements that record what the menu modules do to them.
// Frames run only when a test calls runFrames, which stops after `limit` rounds,
// so a callback that keeps rescheduling itself fails the test instead of hanging.
export function createFakeDom() {
  const frames = [];
  const documentListeners = [];
  const windowListeners = [];
  const rootClasses = new Set();
  const media = { matches: false, listeners: [], addEventListener(name, handler) { this.listeners.push([name, handler]); } };
  const document = {
    activeElement: null,
    modalOpen: false,
    documentElement: {
      classList: {
        add: name => rootClasses.add(name), remove: name => rootClasses.delete(name),
        contains: name => rootClasses.has(name),
        toggle(name, enabled) { if (enabled) rootClasses.add(name); else rootClasses.delete(name); },
      },
    },
    querySelector(selector) {
      assert.equal(selector, ".modal:not(.hidden)");
      return document.modalOpen ? {} : null;
    },
    // The open dialog, when a test shows a specific one instead of only setting modalOpen.
    openModal: null,
    querySelectorAll(selector) {
      assert.equal(selector, ".modal:not(.hidden)");
      return document.modalOpen ? [document.openModal || {}] : [];
    },
    addEventListener(name, handler, options) {
      documentListeners.push({ name, handler, capture: options === true || options?.capture === true });
    },
  };
  const window = {
    innerWidth: 1000, innerHeight: 700,
    addEventListener(name, handler) { windowListeners.push({ name, handler }); },
    requestAnimationFrame(callback) { frames.push(callback); return frames.length; },
    matchMedia(query) {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    },
  };
  return {
    document, window, media, rootClasses, documentListeners, windowListeners,
    pendingFrames: () => frames.length,
    stepFrame() { frames.splice(0).forEach(callback => callback()); },
    runFrames(limit = 10) {
      for (let round = 0; frames.length; round += 1) {
        assert(round < limit, "Frame callbacks kept rescheduling");
        frames.splice(0).forEach(callback => callback());
      }
    },
    // Capture listeners run before bubble listeners, in registration order.
    fireDocument(name, event) {
      const matching = documentListeners.filter(listener => listener.name === name);
      return [...matching.filter(listener => listener.capture), ...matching.filter(listener => !listener.capture)]
        .map(listener => listener.handler(event));
    },
    fireWindow: (name, event) => windowListeners.filter(listener => listener.name === name).map(listener => listener.handler(event)),
    documentCapture: name => documentListeners.filter(listener => listener.name === name).map(listener => listener.capture),
  };
}

// `within` lists the selectors this element is inside, which is all closest() reports.
// `selectors` maps exact querySelector strings to the element they should return.
export function fakeElement(dom, { hidden = false, items = [], within = [], selectors = new Map(), disabled = false, dataset = {}, name = "" } = {}) {
  const classes = new Set(hidden ? ["hidden"] : []);
  const attributes = new Map();
  const listeners = [];
  const element = {
    name, ownerDocument: dom.document, disabled, dataset, style: {}, offsetWidth: 0, offsetHeight: 0, focusCount: 0,
    classes, attributes, items,
    classList: {
      add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value),
      toggle(value, enabled) { if (enabled) classes.add(value); else classes.delete(value); },
    },
    setAttribute: (key, value) => attributes.set(key, value),
    getAttribute: key => attributes.get(key) ?? null,
    removeAttribute: key => attributes.delete(key),
    value: "", textContent: "", isConnected: true, selectCount: 0, clickCount: 0, children: [],
    replaceChildren(...children) { element.children = children; },
    select() { element.selectCount += 1; },
    // Like a real click: the onclick property runs, then any click listeners.
    click(event = {}) { element.clickCount += 1; element.onclick?.(event); return element.emit("click", event); },
    addEventListener(eventName, handler) { listeners.push({ name: eventName, handler }); },
    emit: (eventName, event) => listeners.filter(listener => listener.name === eventName).map(listener => listener.handler(event)),
    hasListener: eventName => listeners.some(listener => listener.name === eventName),
    focus() { element.focusCount += 1; dom.document.activeElement = element; },
    contains: node => node === element || items.includes(node),
    closest: selector => (within.includes(selector) ? element : null),
    querySelector(selector) {
      if (selectors.has(selector)) return selectors.get(selector);
      assert.equal(selector, ENABLED_ITEMS, `Unexpected selector ${selector}`);
      return element.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, ENABLED_ITEMS, `Unexpected selector ${selector}`);
      return items.filter(item => !item.classes.has("hidden") && !item.disabled);
    },
  };
  return element;
}

export function menuItem(dom, name, options = {}) {
  return fakeElement(dom, { name, ...options });
}

// A key event; preventDefault and stopPropagation are recorded.
export function keyEvent(key, extra = {}) {
  return {
    key, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; },
    ...extra,
  };
}

// An event target that is inside exactly the listed selectors.
export const targetWithin = (...selectors) => ({ closest: selector => (selectors.includes(selector) ? {} : null) });
