import { menuFocusIndex } from "./track-state.js";

// Wires Arrow, Home, End, and Escape for a menu. With a trigger, ArrowDown and
// ArrowUp on it open the menu and focus the first or last item. With
// closeOnTab, Tab closes the menu instead of moving focus to the next control.
export function installMenuKeyboard(menu, { items, close, trigger = null, open = null, closeOnTab = false }) {
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" || (closeOnTab && event.key === "Tab")) {
      event.preventDefault();
      close();
      return;
    }
    const list = items();
    const next = menuFocusIndex(event.key, list.indexOf(menu.ownerDocument.activeElement), list.length);
    if (next === null) return;
    event.preventDefault();
    list[next].focus();
  });
  if (!trigger) return;
  trigger.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open();
    const list = items();
    (event.key === "ArrowDown" ? list[0] : list.at(-1))?.focus();
  });
}

// Marks a menu trigger open or closed. While open, its tooltip is set aside:
// WebKitGTK shows a title tooltip again shortly after a click, over the menu
// the click opened, and drops it at the next pointer movement once the title is
// gone. A trigger's label and aria-label still name it.
export function setMenuExpanded(trigger, expanded) {
  trigger.setAttribute("aria-expanded", String(expanded));
  if (expanded) {
    const title = trigger.getAttribute("title");
    if (title === null) return;
    trigger.dataset.closedTitle = title;
    trigger.removeAttribute("title");
  } else if (trigger.dataset.closedTitle !== undefined) {
    trigger.setAttribute("title", trigger.dataset.closedTitle);
    delete trigger.dataset.closedTitle;
  }
}

export const enabledMenuItems = menu => () => [...menu.querySelectorAll('[role="menuitem"]:not(.hidden):not([disabled])')];

// The Find menu stays beside the Find bar in main.js, so closing it is injected.
export function installToolsMenu({ document, window, trigger, menu, closeFindMenu, invoke, statusError }) {
  function close({ returnFocus = false } = {}) {
    if (menu.classList.contains("hidden")) return;
    menu.classList.add("hidden");
    setMenuExpanded(trigger, false);
    if (returnFocus) trigger.focus();
  }
  function open() {
    if (document.querySelector(".modal:not(.hidden)")) return;
    closeFindMenu();
    menu.classList.remove("hidden");
    setMenuExpanded(trigger, true);
  }
  trigger.onclick = event => {
    event.stopPropagation();
    if (menu.classList.contains("hidden")) open();
    else close({ returnFocus: true });
  };
  installMenuKeyboard(menu, {
    items: enabledMenuItems(menu),
    close: () => close({ returnFocus: true }),
    trigger,
    open,
  });
  menu.addEventListener("focusout", () => {
    window.requestAnimationFrame(() => {
      if (!document.activeElement?.closest(".tools-toolbar")) close();
    });
  });
  menu.querySelector('[data-tool="filename-formatter"]').onclick = async () => {
    close();
    try {
      await invoke("open_filename_formatter");
    } catch (error) {
      statusError("Could not open Automatic Filename Formatter.", error);
    }
  };
  document.addEventListener("pointerdown", event => {
    if (!event.target.closest(".tools-toolbar")) close();
  });
  return { open, close };
}

// Shows a fixed-position menu at x, y, kept inside the window, and focuses its
// first enabled item.
function showMenuAt(window, menu, x, y) {
  menu.style.left = `${Math.min(x, window.innerWidth - menu.offsetWidth - 6)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - menu.offsetHeight - 6)}px`;
  menu.classList.remove("hidden");
  // Measure after it becomes visible so a menu near an edge stays on-screen.
  menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - menu.offsetWidth - 6))}px`;
  menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - menu.offsetHeight - 6))}px`;
  window.requestAnimationFrame(() => menu.querySelector('[role="menuitem"]:not(.hidden):not([disabled])')?.focus());
}

// main.js prepares the menu's labels and selection before calling show(). Actions
// run through runAction after the menu closes and focus has returned to the grid.
export function installCellContextMenu({ document, window, menu, grid, targetForTrackId, runAction }) {
  let contextCell = null;
  let contextMenuReturnFocus = null;
  function close(returnFocus = false) {
    contextCell = null;
    menu.classList.add("hidden");
    if (returnFocus) contextMenuReturnFocus?.focus?.();
    contextMenuReturnFocus = null;
  }
  function show({ trackId, key }, x, y) {
    contextCell = { trackId, key };
    contextMenuReturnFocus = grid;
    showMenuAt(window, menu, x, y);
  }
  menu.addEventListener("click", e => {
    const action = e.target.closest("button")?.dataset.action;
    const target = contextCell ? targetForTrackId(contextCell.trackId, contextCell.key) : null;
    // Return focus to the grid first; actions that open an editor or dialog move it on.
    close(true);
    if (!action || !target) return;
    runAction(action, target);
  });
  document.addEventListener("pointerdown", e => { if (!e.target.closest("#cell-context-menu")) close(); }, true);
  window.addEventListener("blur", close);
  installMenuKeyboard(menu, {
    items: enabledMenuItems(menu),
    close: () => close(true),
    closeOnTab: true,
  });
  // WebKit clears focus on mousedown over a button, so only a move to another
  // element closes the menu. Closing on any focus loss would hide the menu before
  // a mouse click on one of its items lands.
  menu.addEventListener("focusout", event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) close();
  });
  return { show, close };
}

// The menu a pinnable column header opens. Its one item pins or unpins that
// column. focusTarget gets focus back when the menu closes: the header's sort
// button after a keyboard open, the grid after a right-click.
export function installColumnContextMenu({ document, window, menu, togglePin }) {
  const label = menu.querySelector("[data-label]");
  let contextField = null;
  let returnFocus = null;
  function close(restoreFocus = false) {
    contextField = null;
    menu.classList.add("hidden");
    if (restoreFocus) returnFocus?.focus?.();
    returnFocus = null;
  }
  function show({ field, pinned }, x, y, focusTarget) {
    contextField = field;
    returnFocus = focusTarget;
    label.textContent = pinned ? "Unpin column" : "Pin column";
    showMenuAt(window, menu, x, y);
  }
  menu.addEventListener("click", event => {
    const field = contextField;
    const action = event.target.closest("button")?.dataset.action;
    close(true);
    if (action === "pin" && field) togglePin(field);
  });
  document.addEventListener("pointerdown", event => { if (!event.target.closest("#column-context-menu")) close(); }, true);
  window.addEventListener("blur", () => close());
  installMenuKeyboard(menu, {
    items: enabledMenuItems(menu),
    close: () => close(true),
    closeOnTab: true,
  });
  menu.addEventListener("focusout", event => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) close();
  });
  return { show, close };
}
