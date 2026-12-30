import { collectInteractionDiagnostics, installInteractionDiagnostics } from "./interaction-diagnostics.js";

const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
const ENTER = "\uE007";
const CONTROL = "\uE009";
const SHIFT = "\uE008";
const ESCAPE = "\uE00C";

// Each poll is already a WebDriver round trip, so a short pause keeps the app
// responsive while cutting the time a wait overshoots its condition.
export const POLL_INTERVAL_MS = 20;

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export function formatTrackCountDiagnostics(snapshot) {
  return [
    `actual track count: ${JSON.stringify(snapshot.trackCount)}`,
    `status: ${JSON.stringify(snapshot.status)}`,
    `import appears active: ${snapshot.importAppearsActive}`,
    `import issues available: ${snapshot.importIssuesAvailable}`,
    `import issue summary: ${JSON.stringify(snapshot.importIssueSummary)}`,
  ].join("; ");
}

export function formatCoverCellDiagnostics(snapshot) {
  return [
    `cell data-value: ${JSON.stringify(snapshot.cellValue)}`,
    `cell content: ${JSON.stringify(snapshot.cellContent)}`,
    `status: ${JSON.stringify(snapshot.status)}`,
  ].join("; ");
}

export class WebDriverClient {
  constructor(port, sessionId) {
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.sessionId = sessionId;
    this.window = null;
    this.closedWindows = new Set();
  }

  static async connect(port) {
    const client = new WebDriverClient(port, null);
    const session = await client.request("POST", "/session", {
      capabilities: { alwaysMatch: {} },
    });
    if (!session?.sessionId) throw new Error("WebDriver did not return a session ID.");
    client.sessionId = session.sessionId;
    return client;
  }

  async request(method, pathname, body) {
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.value?.error) {
      const error = new Error(payload?.value?.message ?? `${method} ${pathname} failed (${response.status}).`);
      error.code = payload?.value?.error;
      throw error;
    }
    return payload?.value;
  }

  sessionPath(pathname = "") {
    return `/session/${this.sessionId}${pathname}`;
  }

  async find(selector) {
    const element = await this.request("POST", this.sessionPath("/element"), {
      using: "css selector",
      value: selector,
    });
    const elementId = element?.[ELEMENT_KEY];
    if (!elementId) throw new Error(`WebDriver returned no element ID for "${selector}".`);
    return elementId;
  }

  async waitForElement(selector, timeout = 15_000) {
    let elementId;
    await this.waitUntil(async () => {
      try {
        elementId = await this.find(selector);
        return true;
      } catch (error) {
        if (error.code === "no such element") return false;
        throw error;
      }
    }, timeout, `Expected "${selector}" to appear`);
    return elementId;
  }

  async click(selector) {
    const elementId = await this.waitForElement(selector);
    await this.request("POST", this.sessionPath(`/element/${elementId}/click`), {});
  }

  async clear(elementId) {
    await this.request("POST", this.sessionPath(`/element/${elementId}/clear`), {});
  }

  async sendKeys(elementId, text) {
    await this.request("POST", this.sessionPath(`/element/${elementId}/value`), { text });
  }

  async pressEnter() {
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{
        type: "key",
        id: "keyboard",
        actions: [
          { type: "keyDown", value: ENTER },
          { type: "keyUp", value: ENTER },
        ],
      }],
    });
  }

  async pressEscape() {
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{
        type: "key",
        id: "keyboard",
        actions: [
          { type: "keyDown", value: ESCAPE },
          { type: "keyUp", value: ESCAPE },
        ],
      }],
    });
  }

  async movePointerTo(selector) {
    const elementId = await this.waitForElement(selector);
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [
        { type: "pointerMove", duration: 0, origin: { [ELEMENT_KEY]: elementId }, x: 0, y: 0 },
      ] }],
    });
  }

  // Element Click sends an untrusted click with detail 0 and no mousedown.
  // A pointer action sequence produces the trusted events a real mouse sends.
  async mouseClick(selector) {
    const elementId = await this.waitForElement(selector);
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions: [
        { type: "pointerMove", duration: 0, origin: { [ELEMENT_KEY]: elementId }, x: 0, y: 0 },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ] }],
    });
  }

  async pressTab({ shift = false } = {}) {
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{ type: "key", id: "keyboard", actions: [
        ...(shift ? [{ type: "keyDown", value: SHIFT }] : []),
        { type: "keyDown", value: "\uE004" },
        { type: "keyUp", value: "\uE004" },
        ...(shift ? [{ type: "keyUp", value: SHIFT }] : []),
      ] }],
    });
  }

  async pressShortcut(key, { shift = false } = {}) {
    const modifiers = [CONTROL, ...(shift ? [SHIFT] : [])];
    await this.request("POST", this.sessionPath("/actions"), {
      actions: [{
        type: "key",
        id: "keyboard",
        actions: [
          ...modifiers.map(value => ({ type: "keyDown", value })),
          { type: "keyDown", value: key },
          { type: "keyUp", value: key },
          ...modifiers.reverse().map(value => ({ type: "keyUp", value })),
        ],
      }],
    });
  }

  async text(selector) {
    const elementId = await this.find(selector);
    return this.request("GET", this.sessionPath(`/element/${elementId}/text`));
  }

  async attribute(selector, name) {
    const elementId = await this.find(selector);
    return this.request("GET", this.sessionPath(`/element/${elementId}/attribute/${encodeURIComponent(name)}`));
  }

  async rect(selector) {
    const elementId = await this.find(selector);
    return this.request("GET", this.sessionPath(`/element/${elementId}/rect`));
  }

  async setWindowRect(width, height) {
    return this.request("POST", this.sessionPath("/window/rect"), { width, height });
  }

  async waitForNativeWindowSize(width, height, timeout = 5_000) {
    let snapshot;
    try {
      await this.waitUntil(async () => {
        snapshot = await this.executeAsync(`
          const done = arguments[arguments.length - 1];
          const view = window.__TAURI__.window.getCurrentWindow();
          Promise.all([view.innerSize(), view.scaleFactor()]).then(([size, scale]) =>
            done({width: size.width / scale, height: size.height / scale,
              zoom: size.width / scale / innerWidth, availableHeight: screen.availHeight}),
            error => done({error: String(error)}));
        `);
        if (snapshot.error) throw new Error(snapshot.error);
        return snapshot.width === width && snapshot.height === height;
      }, timeout, `Expected native content size ${width} by ${height}`);
      return snapshot;
    } catch (error) {
      error.message += `: ${JSON.stringify(snapshot)}`;
      throw error;
    }
  }

  // The page can report a new zoom before it has resized, so wait for both, then
  // for the frames that run its resize handlers.
  async waitForZoom(percent, timeout = 5_000) {
    let snapshot;
    try {
      await this.waitUntil(async () => {
        snapshot = await this.executeAsync(`
          const done = arguments[arguments.length - 1];
          const view = window.__TAURI__.window.getCurrentWindow();
          Promise.all([view.innerSize(), view.scaleFactor()]).then(([size, scale]) =>
            done({reported: document.documentElement.dataset.zoomPercent, actual: size.width / scale / innerWidth}),
            error => done({error: String(error)}));
        `);
        if (snapshot.error) throw new Error(snapshot.error);
        return snapshot.reported === String(percent) && Math.abs(snapshot.actual - percent / 100) < 0.005;
      }, timeout, `Expected ${percent}% zoom`);
    } catch (error) {
      error.message += `: ${JSON.stringify(snapshot)}`;
      throw error;
    }
    // A window behind another one can be hidden, and macOS draws no frames for it.
    await this.executeAsync(`
      const done = arguments[arguments.length - 1];
      if (document.hidden) { done(); return; }
      document.addEventListener("visibilitychange", () => { if (document.hidden) done(); }, { once: true });
      requestAnimationFrame(() => requestAnimationFrame(() => done()));
    `);
  }

  async waitForStartup(timeout = 15_000) {
    let snapshot;
    try {
      await this.waitUntil(async () => {
        snapshot = await this.executeSync(`
          const mode = document.documentElement.dataset.startupMode;
          const surface = document.querySelector(mode === "editor" ? "#app-toolbar" : "#startup-recovery");
          const style = surface && getComputedStyle(surface);
          return { mode: mode || null, visibility: style?.visibility || null,
            displayed: Boolean(surface?.getClientRects().length) };
        `);
        return ["editor", "recovery"].includes(snapshot.mode)
          && snapshot.visibility === "visible" && snapshot.displayed;
      }, timeout, "Expected Vauta's startup surface to be visible");
    } catch (error) {
      error.message += `: ${JSON.stringify(snapshot)}`;
      throw error;
    }
  }

  async activateWindow(timeout = 5_000) {
    const deadline = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const activateError = await this.executeAsync(`
          const done = arguments[arguments.length - 1];
          if (!window.__TAURI__?.core?.invoke) { done("the Tauri IPC bridge is not ready"); return; }
          window.__TAURI__.core.invoke("force_activate_window")
            .then(() => done(null), error => done(String(error)));
        `);
        if (activateError === null) {
          // A successful native call does not guarantee focus. Reserve time
          // for another activation if the window does not acquire it.
          await this.waitUntil(
            async () => await this.executeSync("return document.hasFocus();") === true,
            Math.min(500, deadline - Date.now()),
            "Expected Vauta's window to be active",
          );
          return;
        }
        lastError = new Error(`force_activate_window failed: ${activateError}`);
      } catch (error) {
        lastError = error;
      }
      await delay(Math.min(100, Math.max(deadline - Date.now(), 0)));
    }
    throw lastError ?? new Error("Could not activate Vauta's window.");
  }

  async currentWindowHandle() {
    return this.request("GET", this.sessionPath("/window"));
  }

  async windowHandles() {
    return this.request("GET", this.sessionPath("/window/handles"));
  }

  async switchToWindow(handle) {
    this.window = handle;
    return this.request("POST", this.sessionPath("/window"), { handle });
  }

  async closeWindow() {
    this.closedWindows.add(this.window);
    return this.request("DELETE", this.sessionPath("/window"));
  }

  async waitForText(selector, expected, timeout = 15_000) {
    try {
      await this.waitUntil(async () => {
        try {
          return await this.text(selector) === expected;
        } catch (error) {
          if (error.code === "no such element" || error.code === "stale element reference") return false;
          throw error;
        }
      }, timeout, `Expected "${selector}" to display "${expected}"`);
    } catch (error) {
      if (selector !== "#track-count") throw error;
      try {
        const snapshot = await this.executeSync(`
          const trackCount = document.querySelector("#track-count")?.textContent ?? null;
          const status = document.querySelector("#status")?.textContent ?? null;
          const details = document.querySelector("#import-details");
          const importIssuesAvailable = Boolean(details && !details.classList.contains("hidden"));
          return {
            trackCount,
            status,
            importAppearsActive: typeof status === "string" && (
              status === "Scanning folders and reading tags…"
              || status === "Added files to the import queue."
              || /^Loaded .*; scanned .*…$/.test(status)
            ),
            importIssuesAvailable,
            importIssueSummary: importIssuesAvailable ? status : null,
          };
        `);
        error.message += ` (${formatTrackCountDiagnostics(snapshot)})`;
      } catch (diagnosticError) {
        error.message += ` (startup diagnostics unavailable: ${diagnosticError.message})`;
      }
      throw error;
    }
  }

  async executeAsync(script, args = []) {
    if (process.platform === "win32" && this.closedWindows.has(this.window)) return this.pollAsync(script, args);
    return this.request("POST", this.sessionPath("/execute/async"), { script, args });
  }

  // On Windows the WebDriver plugin sets up its async replies once per window
  // label, so a window that is closed and opened again never gives one.
  async pollAsync(script, args) {
    await this.executeSync(`
      window.vautaE2eAsync = null;
      (function () { ${script} }).apply(null, [...arguments, value => { window.vautaE2eAsync = { value: value ?? null }; }]);
    `, args);
    let result = null;
    await this.waitUntil(async () => {
      result = await this.executeSync("return window.vautaE2eAsync;");
      return result !== null;
    }, 30_000, "Expected the script to answer");
    return result.value;
  }

  async coverCellDiagnostics(selector) {
    return this.executeSync(`
      const cell = document.querySelector(${JSON.stringify(selector)});
      return {
        cellValue: cell?.dataset.value ?? null,
        cellContent: cell?.innerHTML ?? null,
        status: document.querySelector("#status")?.textContent ?? null,
      };
    `);
  }

  async waitForCoverCellValue(selector, predicate, message, timeout = 15_000) {
    try {
      await this.waitUntil(
        async () => predicate(await this.attribute(selector, "data-value")),
        timeout,
        message,
      );
    } catch (error) {
      try {
        const snapshot = await this.coverCellDiagnostics(selector);
        error.message += ` (${formatCoverCellDiagnostics(snapshot)})`;
      } catch (diagnosticError) {
        error.message += ` (cover diagnostics unavailable: ${diagnosticError.message})`;
      }
      throw error;
    }
  }

  async executeSync(script, args = []) {
    return this.request("POST", this.sessionPath("/execute/sync"), { script, args });
  }

  async installInteractionDiagnostics() {
    await this.executeSync(`(${installInteractionDiagnostics.toString()})();`);
  }

  async interactionDiagnostics() {
    return this.executeSync(`return (${collectInteractionDiagnostics.toString()})();`);
  }

  async waitUntil(predicate, timeout, message) {
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
      try {
        if (await predicate()) return;
      } catch (error) {
        lastError = error;
      }
      await delay(POLL_INTERVAL_MS);
    }
    const error = new Error(message);
    if (lastError) error.cause = lastError;
    throw error;
  }

  async deleteSession() {
    if (!this.sessionId) return;
    await this.request("DELETE", this.sessionPath());
    this.sessionId = null;
  }
}
