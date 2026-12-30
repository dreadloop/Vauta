// This file must remain a blocking plain script (no `type="module"` or imports)
// so it runs synchronously before `styles.css` and before the first paint.
// It intentionally duplicates the canonical resolution in `track-state.js`
// (`resolveTheme` / `isDarkTheme`). Keep the two in sync; the structural test
// `test/startup-paint.test.js` and the behavioral tests for the helpers guard
// the contract.
let theme = "auto";
try {
  const stored = localStorage.getItem("vauta-theme");
  if (stored === "auto" || stored === "light" || stored === "dark") theme = stored;
  else {
    // Fall back to the legacy boolean key; anything unrecognized stays automatic.
    const legacy = localStorage.getItem("vauta-dark-mode");
    if (legacy === "true") theme = "dark";
    else if (legacy === "false") theme = "light";
  }
} catch {
  // Keep the automatic theme if storage is unavailable during startup.
}
// While another window or app is in front, the page grays its selection, focus
// ring, and default button as Mac windows do. A window starts active, because a
// hidden window that is about to be revealed has no focus yet.
window.addEventListener("blur", () => document.documentElement.classList.add("window-inactive"));
window.addEventListener("focus", () => document.documentElement.classList.remove("window-inactive"));

const darkModeEnabled = theme === "dark"
  || (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
document.documentElement.classList.toggle("dark", darkModeEnabled);

// A chosen theme also applies to the title bar, which otherwise follows the
// system. The macOS title bar is part of the toolbar, so it already matches.
async function matchTitleBar() {
  if (theme === "auto" || navigator.platform.startsWith("Mac")) return;
  try {
    await window.__TAURI__.core.invoke("set_window_theme", { theme });
  } catch (error) {
    console.error("Could not apply the theme to the title bar", error);
  }
}

// The native page-load callback can precede the first styled compositor frame.
// Move the reveal into the task after the document load so the browser has an
// opportunity to present the saved theme. Animation frames are not used here
// because hidden native windows may throttle them indefinitely.
async function revealWithRetry() {
  try {
    await window.__TAURI__.core.invoke("reveal_window");
  } catch (firstError) {
    await new Promise(resolve => setTimeout(resolve, 100));
    try {
      await window.__TAURI__.core.invoke("reveal_window");
    } catch (error) {
      console.error("Could not reveal Vauta after startup", error || firstError);
    }
  }
}

window.addEventListener("load", () => {
  setTimeout(async () => {
    try {
      const recovery = await window.__TAURI__.core.invoke("startup_recovery_status");
      document.documentElement.dataset.startupMode = recovery.blocked ? "recovery" : "editor";
      window.dispatchEvent(new CustomEvent("vauta-startup-ready", { detail: recovery }));
    } catch (error) {
      document.documentElement.dataset.startupMode = "recovery";
      const recovery = {
        blocked: true,
        issues: [{ workflow: "startup", message: String(error) }],
        omittedIssueCount: 0,
        recoveryDirectory: "Unavailable",
      };
      window.dispatchEvent(new CustomEvent("vauta-startup-ready", { detail: recovery }));
      console.error("Could not determine Vauta startup recovery state", error);
    }
    await matchTitleBar();
    await revealWithRetry();
  }, 0);
}, { once: true });
