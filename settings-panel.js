import { isDarkTheme, resolveTheme, sanitizeCustomLayoutFields, sanitizePinnedColumn, sanitizeRowSize, sanitizeTagLayout } from "./track-state.js";
import { setMenuExpanded } from "./menus.js";

const TAG_LAYOUT_STORAGE_KEY = "vauta-tag-layout";
const CUSTOM_LAYOUT_STORAGE_KEY = "vauta-custom-layout";
const PINNED_COLUMN_STORAGE_KEY = "vauta-pinned-column";
const ROW_SIZE_STORAGE_KEY = "vauta-row-size";

// getStorage is called inside each try block because merely reading
// window.localStorage can throw when the webview blocks site data.
export function storedTagLayout(getStorage) {
  try { return sanitizeTagLayout(getStorage().getItem(TAG_LAYOUT_STORAGE_KEY)); }
  catch { return "spotify"; }
}

export function saveTagLayout(getStorage, layout, warn = console.warn) {
  try { getStorage().setItem(TAG_LAYOUT_STORAGE_KEY, layout); }
  catch (error) { warn("Could not save the tag layout setting", error); }
}

// The Custom layout's fields, or null before Custom is first used.
export function storedCustomLayoutFields(getStorage) {
  try { return sanitizeCustomLayoutFields(JSON.parse(getStorage().getItem(CUSTOM_LAYOUT_STORAGE_KEY))); }
  catch { return null; }
}

export function saveCustomLayoutFields(getStorage, fields, warn = console.warn) {
  try { getStorage().setItem(CUSTOM_LAYOUT_STORAGE_KEY, JSON.stringify(fields)); }
  catch (error) { warn("Could not save the custom layout", error); }
}

export function storedPinnedColumn(getStorage) {
  try { return sanitizePinnedColumn(getStorage().getItem(PINNED_COLUMN_STORAGE_KEY)); }
  catch { return null; }
}

export function savePinnedColumn(getStorage, column, warn = console.warn) {
  try {
    if (column) getStorage().setItem(PINNED_COLUMN_STORAGE_KEY, column);
    else getStorage().removeItem(PINNED_COLUMN_STORAGE_KEY);
  } catch (error) { warn("Could not save the pinned column", error); }
}

export function storedRowSize(getStorage) {
  try { return sanitizeRowSize(getStorage().getItem(ROW_SIZE_STORAGE_KEY)); }
  catch { return "compact"; }
}

export function saveRowSize(getStorage, size, warn = console.warn) {
  try { getStorage().setItem(ROW_SIZE_STORAGE_KEY, size); }
  catch (error) { warn("Could not save the row size setting", error); }
}

// Applying a tag layout rewrites the grid, selection, and Find state, so main.js
// keeps applyTagLayout and the Find and Tools menus; the panel receives them.
export function installSettingsPanel({
  document, window, getStorage, action, panel, themeGroup, tagLayoutControl, tagLayout,
  rowSizeGroup, rowSize, applyRowSize,
  applyTagLayout, closeFindMenu, closeToolsMenu, setNativeTheme = async () => {}, warn = console.warn,
}) {
  const systemDarkTheme = window.matchMedia("(prefers-color-scheme: dark)");
  function storedTheme() {
    try {
      const storage = getStorage();
      return resolveTheme(storage.getItem("vauta-theme"), storage.getItem("vauta-dark-mode"));
    } catch {
      // Fall through to the automatic theme when storage is unavailable.
      return "auto";
    }
  }
  function applyTheme(theme) {
    document.documentElement.classList.toggle("dark", isDarkTheme(theme, systemDarkTheme.matches));
  }
  // theme-init.js sets the title bar at startup, before the window appears.
  function applyNativeTheme(theme) {
    void setNativeTheme(theme).catch(error => warn("Could not apply the theme to the title bar", error));
  }
  tagLayoutControl.addEventListener("change", event => applyTagLayout(event.target.value, { persist: true }));
  tagLayoutControl.value = tagLayout;
  rowSizeGroup.querySelector(`input[value="${rowSize}"]`).checked = true;
  rowSizeGroup.addEventListener("change", event => {
    if (event.target.name !== "row-size") return;
    applyRowSize(event.target.value);
    saveRowSize(getStorage, event.target.value, warn);
  });
  function close({ returnFocus = false } = {}) {
    if (panel.classList.contains("hidden")) return;
    panel.classList.add("hidden");
    setMenuExpanded(action, false);
    if (returnFocus) action.focus();
  }
  // The panel lives outside the toolbar so it escapes the toolbar's drag region and
  // inactive-window dimming. It is fixed-position, so it follows the Settings button
  // here with the same gap and right edge as the Find and Tools menus. Toolbar padding
  // and page zoom both move the button, and zoom changes fire resize.
  function place() {
    const anchor = action.getBoundingClientRect();
    panel.style.top = `${anchor.bottom + 7}px`;
    panel.style.right = `${window.innerWidth - anchor.right}px`;
  }
  window.addEventListener("resize", () => {
    if (!panel.classList.contains("hidden")) place();
  });
  function open() {
    if (document.querySelector(".modal:not(.hidden)")) return;
    closeFindMenu();
    closeToolsMenu();
    place();
    panel.classList.remove("hidden");
    setMenuExpanded(action, true);
    // Focus the panel, not a control, so opening it draws no focus ring.
    // Escape and outside-focus close still apply, and Tab reaches the theme.
    window.requestAnimationFrame(() => panel.focus());
  }
  // The Settings button and the macOS Settings menu item (Cmd+,) both toggle.
  function toggle() {
    if (panel.classList.contains("hidden")) open();
    else close({ returnFocus: true });
  }
  action.onclick = event => {
    event.stopPropagation();
    toggle();
  };
  panel.addEventListener("focusout", event => {
    const nextFocus = event.relatedTarget;
    if (nextFocus && !panel.contains(nextFocus) && nextFocus !== action) close();
  });
  document.addEventListener("pointerdown", event => {
    if (!event.target.closest("#settings-action") && !panel.contains(event.target)) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || panel.classList.contains("hidden")) return;
    event.preventDefault();
    event.stopPropagation();
    close({ returnFocus: true });
  }, true);
  themeGroup.querySelector(`input[value="${storedTheme()}"]`).checked = true;
  themeGroup.addEventListener("change", event => {
    if (event.target.name !== "theme") return;
    document.documentElement.classList.add("theme-changing");
    applyTheme(event.target.value);
    applyNativeTheme(event.target.value);
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      document.documentElement.classList.remove("theme-changing");
    }));
    try {
      const storage = getStorage();
      storage.setItem("vauta-theme", event.target.value);
      storage.removeItem("vauta-dark-mode");
    } catch (error) {
      warn("Could not save the appearance setting", error);
    }
  });
  systemDarkTheme.addEventListener("change", () => {
    // GTK moves the title bar to a changed system theme even when the user chose one here.
    const chosen = ["light", "dark"].find(theme => themeGroup.querySelector(`input[value="${theme}"]:checked`));
    if (chosen) applyNativeTheme(chosen);
    else applyTheme("auto");
  });
  return { open, close, toggle };
}
