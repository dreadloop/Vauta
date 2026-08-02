let theme = "auto";
try {
  const stored = localStorage.getItem("vauta-theme");
  if (stored === "auto" || stored === "light" || stored === "dark") theme = stored;
  else {
    // Migrate the legacy boolean setting; anything unrecognized stays automatic.
    const legacy = localStorage.getItem("vauta-dark-mode");
    if (legacy === "true") theme = "dark";
    else if (legacy === "false") theme = "light";
  }
} catch {
  // Keep the automatic theme if storage is unavailable during startup.
}
const darkModeEnabled = theme === "dark"
  || (theme === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
document.documentElement.classList.toggle("dark", darkModeEnabled);

// The native page-load callback can precede the first styled compositor frame.
// Move the reveal into the task after the document load so the browser has an
// opportunity to present the saved theme. Animation frames are not used here
// because hidden native windows may throttle them indefinitely.
window.addEventListener("load", () => {
  setTimeout(async () => {
    try {
      await window.__TAURI__.core.invoke("reveal_window");
    } catch (error) {
      console.error("Could not reveal Vauta after startup", error);
    }
  }, 0);
}, { once: true });
