let darkModeEnabled = true;
try {
  darkModeEnabled = localStorage.getItem("vauta-dark-mode") !== "false";
} catch {
  // Keep Vauta's dark default if storage is unavailable during startup.
}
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
