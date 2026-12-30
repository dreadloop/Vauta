import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../../theme-init.js", import.meta.url), "utf8");

// Runs the shipped theme-init.js plain script with fakes, then lets a test fire
// the window load event and step the timers it schedules. requestAnimationFrame
// is deliberately missing: hidden native windows can throttle frames forever, so
// the script must not use one.
export function themeInitHarness({ invoke = async () => ({ blocked: false, issues: [] }), platform = "MacIntel", storedTheme = null } = {}) {
  const calls = [];
  const commandArguments = [];
  const listeners = new Map();
  const timers = [];
  const dispatched = [];
  const errors = [];
  const classes = new Set();
  const documentElement = {
    classes, dataset: {},
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)), add: name => classes.add(name), remove: name => classes.delete(name) },
  };
  const window = {
    matchMedia: () => ({ matches: false }),
    addEventListener: (name, handler) => listeners.set(name, handler),
    dispatchEvent: event => { dispatched.push(event); return true; },
    __TAURI__: { core: { invoke: async (command, args) => { calls.push(command); if (args) commandArguments.push([command, { ...args }]); return invoke(command, calls.filter(name => name === command).length); } } },
  };
  const context = vm.createContext({
    window, document: { documentElement }, navigator: { platform }, localStorage: { getItem: key => (key === "vauta-theme" ? storedTheme : null) },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout: (callback, delay = 0) => { timers.push({ callback, delay }); return timers.length; },
    console: { error: (...args) => errors.push(args) },
    String,
  });
  vm.runInContext(source, context);

  async function flush() { for (let round = 0; round < 5; round++) await new Promise(resolve => setImmediate(resolve)); }
  return {
    calls, commandArguments, dispatched, errors, documentElement, timers,
    hasLoadListener: () => listeners.has("load"),
    fire: name => listeners.get(name)(),
    fireLoad: () => listeners.get("load")(),
    // Runs timers (earliest first) until none remain.
    async runTimers() {
      await flush();
      for (let guard = 0; timers.length; guard++) {
        if (guard > 20) throw new Error("theme-init.js kept scheduling timers");
        timers.sort((a, b) => a.delay - b.delay);
        timers.shift().callback();
        await flush();
      }
    },
    async load() {
      listeners.get("load")();
      await this.runTimers();
    },
  };
}
