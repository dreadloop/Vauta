let darkModeEnabled = true;
try {
  darkModeEnabled = localStorage.getItem("vauta-dark-mode") !== "false";
} catch {
  // Keep Vauta's dark default if storage is unavailable during startup.
}
document.documentElement.classList.toggle("dark", darkModeEnabled);
