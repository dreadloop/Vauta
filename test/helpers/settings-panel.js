import { installSettingsPanel } from "../../settings-panel.js";
import { createFakeDom, fakeElement } from "./fake-dom.js";

export function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
  };
}

// A radio input that records its checked state.
function radio(dom, value) {
  const input = fakeElement(dom, { name: `radio-${value}` });
  input.value = value;
  input.name = "theme";
  input.checked = false;
  return input;
}

// The Settings panel with fakes for what main.js injects. getStorage reads
// `env.storage`, so a test swaps it for a throwing accessor after install.
export function settingsHarness({ storage = memoryStorage(), tagLayout = "spotify", prefersDark = false } = {}) {
  const dom = createFakeDom();
  dom.media.matches = prefersDark;
  const env = { storage, getStorageCalls: 0 };
  const radios = { auto: radio(dom, "auto"), light: radio(dom, "light"), dark: radio(dom, "dark") };
  const themeGroup = fakeElement(dom, { name: "theme-group" });
  themeGroup.querySelector = selector => {
    const match = selector.match(/^input\[value="(auto|light|dark)"\](:checked)?$/);
    if (match) {
      const input = radios[match[1]];
      return match[2] && !input.checked ? null : input;
    }
    if (selector === "input:checked") return Object.values(radios).find(input => input.checked) ?? null;
    if (selector === "input") return radios.auto;
    throw new Error(`Unexpected selector ${selector}`);
  };
  const action = fakeElement(dom, { name: "settings-action" });
  action.setAttribute("aria-expanded", "false");
  action.rect = { bottom: 40, right: 988 };
  action.getBoundingClientRect = () => action.rect;
  const panel = fakeElement(dom, { hidden: true, name: "panel" });
  // Nodes that carry insidePanel stand for the panel's own controls.
  panel.contains = node => node === panel || node?.insidePanel === true;
  const closeButton = fakeElement(dom, { name: "close-settings" });
  const tagLayoutControl = fakeElement(dom, { name: "tag-layout" });
  const log = { closedFind: 0, closedTools: 0, layouts: [], warnings: [] };
  const api = installSettingsPanel({
    document: dom.document, window: dom.window, getStorage: () => { env.getStorageCalls += 1; return env.storage; },
    action, panel, closeButton, themeGroup, tagLayoutControl, tagLayout,
    applyTagLayout: (layout, options) => log.layouts.push([layout, options]),
    closeFindMenu: () => { log.closedFind += 1; },
    closeToolsMenu: () => { log.closedTools += 1; },
    warn: (message, error) => log.warnings.push([message, error?.message]),
  });
  return {
    dom, env, radios, themeGroup, action, panel, closeButton, tagLayoutControl, log, api,
    isOpen: () => !panel.classes.has("hidden"),
    expanded: () => action.getAttribute("aria-expanded"),
    checkedTheme: () => Object.entries(radios).find(([, input]) => input.checked)?.[0] ?? null,
    click: () => {
      const event = { stopped: false, stopPropagation() { this.stopped = true; } };
      action.onclick(event);
      return event;
    },
    isDark: () => dom.rootClasses.has("dark"),
    systemChange: () => dom.media.listeners.filter(([name]) => name === "change").forEach(([, handler]) => handler()),
  };
}
