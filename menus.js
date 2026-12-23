import { menuFocusIndex, selectMenuPlacement, typeaheadIndex } from "./track-state.js";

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

const TYPEAHEAD_RESET_MS = 1000;

// Draws a drop-down's menu in the page, because the system menu cannot be
// aligned with its field or styled on every supported platform. The <select>
// stays the field: it keeps the value, options, and disabled state, and it sends
// the usual input and change events. Its options are read each time it opens.
//
// VoiceOver's press action opens the system menu instead. WebKit handles it
// without sending the page an event, and that menu is fully accessible.
export function installSelectMenu({ document, window, select }) {
  const field = select.parentElement;
  // Covers the window while the menu is open, so a press outside only closes the
  // menu. It sits inside the field, so Settings does not see an outside press.
  const backdrop = document.createElement("div");
  backdrop.className = "select-menu-backdrop hidden";
  const menu = document.createElement("div");
  menu.className = "select-menu hidden";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", select.getAttribute("aria-label"));
  field.append(backdrop, menu);

  let rows = [];
  let usedPointer = false;
  let typed = "";
  let typedAt = 0;
  let pointerX = null;
  let pointerY = null;
  const isOpen = () => !menu.classList.contains("hidden");
  const enabledRows = () => rows.filter(row => !row.option.disabled).map(row => row.element);

  function close() {
    if (!isOpen()) return;
    const heldFocus = menu.contains(document.activeElement);
    menu.classList.add("hidden");
    backdrop.classList.add("hidden");
    setMenuExpanded(select, false);
    if (!heldFocus) return;
    select.focus({ preventScroll: true });
    // main.js hides the focus ring of a drop-down used with the mouse.
    if (usedPointer) select.dataset.pointerFocus = "";
  }
  function open() {
    rows = [...select.options].map(option => {
      const element = document.createElement("div");
      element.className = "select-menu-option";
      element.tabIndex = -1;
      element.textContent = option.textContent;
      element.setAttribute("role", "option");
      element.setAttribute("aria-selected", String(option.value === select.value));
      if (option.disabled) element.setAttribute("aria-disabled", "true");
      return { element, option };
    });
    menu.replaceChildren(...rows.map(row => row.element));
    typed = "";
    pointerX = null;
    pointerY = null;
    const anchor = select.getBoundingClientRect();
    menu.style.minWidth = `${anchor.width}px`;
    menu.style.maxHeight = "";
    menu.classList.remove("hidden");
    backdrop.classList.remove("hidden");
    // Rounded up, because a height even slightly short of the options would scroll.
    const { width, height } = menu.getBoundingClientRect();
    const place = selectMenuPlacement(anchor, { width: Math.ceil(width), height: Math.ceil(height) },
      { width: window.innerWidth, height: window.innerHeight });
    menu.style.left = `${place.left}px`;
    menu.style.top = `${place.top}px`;
    menu.style.maxHeight = `${place.maxHeight}px`;
    setMenuExpanded(select, true);
    (rows.find(row => row.option.value === select.value && !row.option.disabled)?.element || enabledRows()[0])?.focus();
  }
  function choose(element) {
    const row = rows.find(each => each.element === element);
    if (!isOpen() || !row || row.option.disabled) return;
    const { value } = row.option;
    close();
    if (value === select.value) return;
    select.value = value;
    select.dispatchEvent(new window.Event("input", { bubbles: true }));
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  }

  // Preventing these defaults keeps the system menu closed.
  select.addEventListener("mousedown", event => {
    if (event.button !== 0 || select.disabled) return;
    event.preventDefault();
    usedPointer = true;
    open();
  });
  select.addEventListener("keydown", event => {
    if (event.metaKey || event.ctrlKey || select.disabled) return;
    if (!["ArrowDown", "ArrowUp", " ", "Enter", "F4"].includes(event.key)) return;
    event.preventDefault();
    usedPointer = false;
    open();
  });

  // Registered before installMenuKeyboard, so a Tab that closes counts as a key.
  menu.addEventListener("keydown", () => { usedPointer = false; });
  installMenuKeyboard(menu, { items: enabledRows, close, closeOnTab: true });
  menu.addEventListener("keydown", event => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.timeStamp - typedAt > TYPEAHEAD_RESET_MS) typed = "";
    const items = enabledRows();
    const labels = items.map(item => item.textContent);
    // Space chooses, unless it continues a typed name such as "Album Artist".
    if (event.key === "Enter" || (event.key === " " && (!typed || typeaheadIndex(labels, 0, `${typed} `) < 0))) {
      event.preventDefault();
      choose(document.activeElement);
      return;
    }
    if ([...event.key].length !== 1) return;
    event.preventDefault();
    typed += event.key;
    typedAt = event.timeStamp;
    items[typeaheadIndex(labels, items.indexOf(document.activeElement), typed)]?.focus();
  });
  // Settings and Find close on Escape too, Settings from a document capture
  // listener, so an open menu takes the key before either of them.
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !isOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    usedPointer = false;
    close();
  }, true);

  // The highlight is the focused option, so the mouse and keyboard share one.
  // Opening or scrolling under a still pointer also sends mousemove, which must
  // not move it, so the first event only records where the pointer is.
  menu.addEventListener("mousemove", event => {
    const moved = pointerX !== null && (event.clientX !== pointerX || event.clientY !== pointerY);
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (!moved) return;
    const element = event.target.closest(".select-menu-option");
    if (enabledRows().includes(element) && element !== document.activeElement) element.focus({ preventScroll: true });
  });
  menu.addEventListener("mousedown", event => event.preventDefault());
  // Choosing on release also allows press, drag to an option, and let go. The
  // click covers assistive technology, which sends no mouse events.
  for (const name of ["mouseup", "click"]) {
    menu.addEventListener(name, event => {
      if (event.button !== 0) return;
      usedPointer = true;
      choose(event.target.closest(".select-menu-option"));
    });
  }
  backdrop.addEventListener("mousedown", event => {
    event.preventDefault();
    usedPointer = true;
    close();
  });

  // A drag released outside the menu cancels it. The backdrop also covers the
  // field, where the release of the click that opened the menu lands.
  backdrop.addEventListener("mouseup", event => {
    const { left, right, top, bottom } = select.getBoundingClientRect();
    if (event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) return;
    usedPointer = true;
    close();
  });

  menu.addEventListener("focusout", event => {
    if (!menu.contains(event.relatedTarget)) close();
  });
  window.addEventListener("blur", close);
  // A zoom change or window resize moves the field, and so does scrolling Settings.
  window.addEventListener("resize", close);
  document.addEventListener("scroll", event => {
    if (event.target.contains(select)) close();
  }, true);
  return { close };
}
