import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { isDarkTheme, resolveTheme } from "../track-state.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the saved theme is applied before the stylesheet can paint", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const formatterHtml = await readFile(path.join(projectRoot, "formatter.html"), "utf8");
  const initializer = await readFile(path.join(projectRoot, "theme-init.js"), "utf8");

  assert(html.indexOf('src="/theme-init.js"') < html.indexOf('href="/styles.css"'));
  // The theme class is set first, then tokens.css supplies the shared tokens before each window stylesheet.
  for (const [page, stylesheet] of [[html, "styles.css"], [formatterHtml, "formatter.css"]]) {
    assert(page.indexOf('src="/theme-init.js"') < page.indexOf('href="/tokens.css"'));
    assert(page.indexOf('href="/tokens.css"') < page.indexOf(`href="/${stylesheet}"`));
  }
  // The storage keys, system query, and class toggle are exercised by the bootstrap tests below.
  // Must remain a blocking plain script before CSS so the class is present before first paint.
  assert.doesNotMatch(initializer, /^\s*import/m);
  assert.doesNotMatch(initializer, /export/);
  assert.match(html, /<script src="\/theme-init\.js"><\/script>/);
  assert.doesNotMatch(html, /<script[^>]*theme-init\.js[^>]*type="module"/);
});

async function bootstrapDarkEnabled({ stored, legacy, prefersDark, throwsOnStorage = false }) {
  const source = await readFile(path.join(projectRoot, "theme-init.js"), "utf8");
  let toggledDark = null;
  let toggledClass = null;
  const sandbox = {
    localStorage: {
      getItem(key) {
        if (throwsOnStorage) throw new Error("storage unavailable");
        if (key === "vauta-theme") return stored;
        if (key === "vauta-dark-mode") return legacy;
        return null;
      },
    },
    window: {
      matchMedia(query) {
        assert.equal(query, "(prefers-color-scheme: dark)");
        return { matches: prefersDark };
      },
      addEventListener() {},
      dispatchEvent() {},
      __TAURI__: { core: { invoke: async () => {} } },
    },
    document: {
      documentElement: {
        classList: {
          toggle(cls, force) { toggledClass = cls; toggledDark = force; },
        },
        dataset: {},
      },
    },
    console: { error() {} },
    setTimeout() {},
    setInterval() {},
    clearTimeout() {},
    Promise,
    CustomEvent: class CustomEvent { constructor() {} },
  };
  // `theme-init.js` uses bare globals `localStorage`, `window`, `document`.
  sandbox.window.matchMedia = sandbox.window.matchMedia.bind(sandbox.window);
  const context = vm.createContext(sandbox);
  // The script declares `let theme` and `const darkModeEnabled` at top level; running
  // it must not throw and must synchronously toggle the class.
  new vm.Script(source, { filename: "theme-init.js" }).runInContext(context);
  assert.equal(toggledClass, "dark");
  return toggledDark;
}

test("theme-init bootstrap toggles the dark class exactly like the canonical helpers", async () => {
  const cases = [
    { stored: "dark", legacy: null, prefersDark: false, expected: true },
    { stored: "dark", legacy: "false", prefersDark: false, expected: true },
    { stored: "light", legacy: "true", prefersDark: true, expected: false },
    { stored: "light", legacy: null, prefersDark: true, expected: false },
    { stored: "auto", legacy: null, prefersDark: true, expected: true },
    { stored: "auto", legacy: null, prefersDark: false, expected: false },
    { stored: "auto", legacy: "true", prefersDark: false, expected: false }, // stored wins
    { stored: null, legacy: "true", prefersDark: false, expected: true },
    { stored: null, legacy: "false", prefersDark: true, expected: false },
    { stored: null, legacy: null, prefersDark: true, expected: true },
    { stored: null, legacy: null, prefersDark: false, expected: false },
    { stored: "invalid", legacy: "true", prefersDark: false, expected: true },
    { stored: "invalid", legacy: null, prefersDark: true, expected: true },
    { stored: "invalid", legacy: null, prefersDark: false, expected: false },
    { stored: "", legacy: "true", prefersDark: false, expected: true },
    { stored: "Dark", legacy: "false", prefersDark: false, expected: false }, // case-sensitive
  ];
  for (const { stored, legacy, prefersDark, expected } of cases) {
    const canonical = isDarkTheme(resolveTheme(stored, legacy), prefersDark);
    assert.equal(canonical, expected, `canonical mismatch for stored=${String(stored)} legacy=${String(legacy)} prefersDark=${prefersDark}`);
    const bootstrapped = await bootstrapDarkEnabled({ stored, legacy, prefersDark });
    assert.equal(bootstrapped, expected, `bootstrap mismatch for stored=${String(stored)} legacy=${String(legacy)} prefersDark=${prefersDark}`);
    assert.equal(bootstrapped, canonical, `bootstrap diverged from canonical for stored=${String(stored)} legacy=${String(legacy)}`);
  }
});

test("theme-init tolerates unavailable storage like the canonical fallback", async () => {
  const bootstrapped = await bootstrapDarkEnabled({ stored: "dark", legacy: "true", prefersDark: true, throwsOnStorage: true });
  const canonical = isDarkTheme(resolveTheme(null, null), true); // storage unavailable -> auto fallback
  // When storage throws, theme-init keeps "auto", so result follows system preference.
  // The canonical helpers are pure and don't throw; callers wrap them in try/catch to get auto.
  assert.equal(bootstrapped, true);
  // Demonstrate that the fallback matches auto+prefersDark.
  assert.equal(bootstrapped, canonical);
  const bootstrappedLight = await bootstrapDarkEnabled({ stored: "dark", legacy: "true", prefersDark: false, throwsOnStorage: true });
  assert.equal(bootstrappedLight, false);
});

test("a window grays while another window is in front and starts active", async () => {
  const { themeInitHarness } = await import("./helpers/theme-init.js");
  const harness = themeInitHarness();
  const classes = harness.documentElement.classes;
  assert.equal(classes.has("window-inactive"), false, "a window about to be revealed has no focus yet but must not start gray");
  harness.fire("blur");
  assert.equal(classes.has("window-inactive"), true);
  harness.fire("focus");
  assert.equal(classes.has("window-inactive"), false);
});
