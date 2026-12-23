import assert from "node:assert/strict";
import test from "node:test";
import { enabledMenuItems, installMenuKeyboard, setMenuExpanded } from "../menus.js";
import { createFakeDom, fakeElement, keyEvent, menuItem, targetWithin } from "./helpers/fake-dom.js";
import { runMainSlices } from "./helpers/main-slices.js";
import { columnMenuHarness, contextMenuHarness, selectMenuHarness, toolsMenuHarness } from "./helpers/menus.js";

function keyboardHarness({ withTrigger = true, closeOnTab = false, labels = ["a", "b", "c"] } = {}) {
  const dom = createFakeDom();
  const items = labels.map(name => menuItem(dom, name));
  const menu = fakeElement(dom, { items });
  const trigger = fakeElement(dom, { name: "trigger" });
  const log = { closed: 0, opened: 0 };
  installMenuKeyboard(menu, {
    items: enabledMenuItems(menu), close: () => { log.closed += 1; },
    trigger: withTrigger ? trigger : null, open: () => { log.opened += 1; }, closeOnTab,
  });
  const press = (key, target = menu) => {
    const event = keyEvent(key);
    target.emit("keydown", event);
    return event;
  };
  return { dom, items, menu, trigger, log, press, focused: () => dom.document.activeElement };
}

test("main.js hands the Tools menu its trigger, menu, native call, and the Find menu closer", () => {
  const elements = { toolsMenuAction: {}, toolsMenu: {} };
  const environment = { document: {}, window: {}, invoke() {}, statusError() {}, find: { closeMenu() {} } };
  let options;
  const context = {
    ...elements, ...environment,
    installToolsMenu: received => { options = received; return { close() {} }; },
  };
  runMainSlices(context, ["const { close: closeToolsMenu } = installToolsMenu(", "function applyTagLayout("]);
  assert.equal(options.document, environment.document);
  assert.equal(options.window, environment.window);
  assert.equal(options.trigger, elements.toolsMenuAction);
  assert.equal(options.menu, elements.toolsMenu);
  assert.equal(options.closeFindMenu, environment.find.closeMenu);
  assert.equal(options.invoke, environment.invoke);
  assert.equal(options.statusError, environment.statusError);
});

test("main.js hands the cell context menu its menu, grid, target lookup, and action runner", () => {
  const environment = { document: {}, window: {}, contextMenu: {}, grid: {}, targetForTrackId() {}, runContextMenuAction() {} };
  let options;
  const context = { ...environment, installCellContextMenu: received => { options = received; return {}; } };
  runMainSlices(context, ["const cellContextMenu = installCellContextMenu(", "const columnContextMenu = installColumnContextMenu("]);
  assert.equal(options.document, environment.document);
  assert.equal(options.window, environment.window);
  assert.equal(options.menu, environment.contextMenu);
  assert.equal(options.grid, environment.grid);
  assert.equal(options.targetForTrackId, environment.targetForTrackId);
  assert.equal(options.runAction, environment.runContextMenuAction);
});

test("menu keyboard: Arrow, Home, and End move focus through the enabled items and wrap", () => {
  const { items, menu, press, focused, dom } = keyboardHarness();
  dom.document.activeElement = items[0];
  assert.equal(press("ArrowUp").prevented, true);
  assert.equal(focused(), items[2]);
  press("ArrowDown");
  assert.equal(focused(), items[0]);
  press("ArrowDown");
  assert.equal(focused(), items[1]);
  press("End");
  assert.equal(focused(), items[2]);
  press("Home");
  assert.equal(focused(), items[0]);
  // Focus outside the list starts at the first item going down and the last going up.
  dom.document.activeElement = menu;
  press("ArrowDown");
  assert.equal(focused(), items[0]);
  dom.document.activeElement = menu;
  press("ArrowUp");
  assert.equal(focused(), items[2]);
});

test("menu keyboard skips hidden and disabled items and tolerates an empty menu", () => {
  const { items, press, focused, dom } = keyboardHarness({ labels: ["a", "b", "c", "d"] });
  items[1].classList.add("hidden");
  items[2].disabled = true;
  dom.document.activeElement = items[0];
  press("ArrowDown");
  assert.equal(focused(), items[3]);
  press("ArrowDown");
  assert.equal(focused(), items[0]);
  items.forEach(item => { item.disabled = true; });
  dom.document.activeElement = null;
  assert.equal(press("ArrowDown").prevented, false);
  assert.equal(press("Home").prevented, false);
});

test("menu keyboard: Escape closes, other keys and Tab pass through unless closeOnTab is set", () => {
  const { log, press, focused, items, dom } = keyboardHarness();
  dom.document.activeElement = items[1];
  assert.equal(press("Escape").prevented, true);
  assert.equal(log.closed, 1);
  assert.equal(press("x").prevented, false);
  assert.equal(press("Tab").prevented, false);
  assert.equal(press("Enter").prevented, false);
  assert.equal(log.closed, 1);
  assert.equal(focused(), items[1]);

  const withTab = keyboardHarness({ closeOnTab: true });
  assert.equal(withTab.press("Tab").prevented, true);
  assert.equal(withTab.log.closed, 1);
  assert.equal(withTab.press("Escape").prevented, true);
  assert.equal(withTab.log.closed, 2);
});

test("menu keyboard: ArrowDown and ArrowUp on the trigger open the menu and focus the first or last item", () => {
  const { trigger, log, press, focused, items } = keyboardHarness();
  assert.equal(press("ArrowUp", trigger).prevented, true);
  assert.equal(log.opened, 1);
  assert.equal(focused(), items[2]);
  assert.equal(press("ArrowDown", trigger).prevented, true);
  assert.equal(log.opened, 2);
  assert.equal(focused(), items[0]);
  assert.equal(press("Enter", trigger).prevented, false);
  assert.equal(press("Escape", trigger).prevented, false);
  assert.equal(log.opened, 2);
  assert.equal(log.closed, 0);
  // A menu with no trigger adds no trigger listener.
  assert.equal(keyboardHarness({ withTrigger: false }).trigger.hasListener("keydown"), false);
});

test("Tools menu opens from its button, closes other menus, and refuses to open over a dialog", () => {
  const h = toolsMenuHarness();
  assert.equal(h.expanded(), "false");
  const event = h.click();
  assert.equal(event.stopped, true);
  assert.equal(h.isOpen(), true);
  assert.equal(h.expanded(), "true");
  assert.equal(h.log.closedFind, 1);
  h.click();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.trigger.focusCount, 1, "closing from the button returns focus to it");

  h.dom.document.modalOpen = true;
  h.click();
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.log.closedFind, 1, "a blocked open leaves the Find menu alone");
});

test("Tools menu keyboard: Escape returns focus to the button, Tab is left to the browser, arrows on the button open it", () => {
  const h = toolsMenuHarness();
  h.click();
  h.dom.document.activeElement = h.items[1];
  const tab = keyEvent("Tab");
  h.menu.emit("keydown", tab);
  assert.equal(tab.prevented, false);
  assert.equal(h.isOpen(), true);
  const escape = keyEvent("Escape");
  h.menu.emit("keydown", escape);
  assert.equal(escape.prevented, true);
  assert.equal(h.isOpen(), false);
  assert.equal(h.expanded(), "false");
  assert.equal(h.dom.document.activeElement, h.trigger);

  h.trigger.emit("keydown", keyEvent("ArrowDown"));
  assert.equal(h.isOpen(), true);
  assert.equal(h.dom.document.activeElement, h.items[0]);
  h.menu.emit("keydown", keyEvent("Escape"));
  h.trigger.emit("keydown", keyEvent("ArrowUp"));
  assert.equal(h.isOpen(), true);
  assert.equal(h.dom.document.activeElement, h.items.at(-1));
});

test("an open menu sets its trigger's tooltip aside and restores it on close", () => {
  const dom = createFakeDom();
  const trigger = fakeElement(dom, { name: "trigger" });
  trigger.setAttribute("title", "Tools");
  setMenuExpanded(trigger, true);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(trigger.getAttribute("title"), null);
  setMenuExpanded(trigger, true);
  setMenuExpanded(trigger, false);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(trigger.getAttribute("title"), "Tools");
  setMenuExpanded(trigger, false);
  assert.equal(trigger.getAttribute("title"), "Tools");

  const untitled = fakeElement(dom, { name: "untitled" });
  setMenuExpanded(untitled, true);
  setMenuExpanded(untitled, false);
  assert.equal(untitled.getAttribute("title"), null);

  const h = toolsMenuHarness();
  h.trigger.setAttribute("title", "Tools");
  h.click();
  assert.equal(h.trigger.getAttribute("title"), null, "the open Tools menu hides its button's tooltip");
  h.click();
  assert.equal(h.trigger.getAttribute("title"), "Tools");
});

test("closing a Tools menu that is already closed does not take focus", () => {
  const h = toolsMenuHarness();
  h.api.close({ returnFocus: true });
  assert.equal(h.trigger.focusCount, 0);
  h.api.open();
  assert.equal(h.isOpen(), true);
  h.api.close();
  assert.equal(h.trigger.focusCount, 0);
  assert.equal(h.isOpen(), false);
});

test("Tools menu closes when focus or a click leaves its toolbar", () => {
  const h = toolsMenuHarness();
  h.api.open();
  h.dom.document.activeElement = h.items[1];
  h.menu.emit("focusout", {});
  assert.equal(h.dom.pendingFrames(), 1);
  h.dom.runFrames();
  assert.equal(h.isOpen(), true, "focus that stays inside the toolbar keeps the menu open");
  h.dom.document.activeElement = fakeElement(h.dom);
  h.menu.emit("focusout", {});
  h.dom.runFrames();
  assert.equal(h.isOpen(), false);

  h.api.open();
  h.dom.document.activeElement = null;
  h.menu.emit("focusout", {});
  h.dom.runFrames();
  assert.equal(h.isOpen(), false, "no focused element counts as outside");

  h.api.open();
  h.dom.fireDocument("pointerdown", { target: targetWithin(".tools-toolbar") });
  assert.equal(h.isOpen(), true);
  h.dom.fireDocument("pointerdown", { target: targetWithin() });
  assert.equal(h.isOpen(), false);
  assert.equal(h.trigger.focusCount, 0);
});

test("the formatter item closes the menu, then opens the formatter window", async () => {
  const h = toolsMenuHarness();
  h.api.open();
  await h.formatter.onclick();
  assert.deepEqual(h.log.invokes, ["open_filename_formatter"]);
  assert.deepEqual(h.log.order, ["invoke:closed"]);
  assert.equal(h.trigger.focusCount, 0, "the window opens without pulling focus back to the button");
  assert.deepEqual(h.log.statuses, []);
});

test("a formatter window failure reports through the status error", async () => {
  const h = toolsMenuHarness({ invoke: async () => { throw new Error("window failed"); } });
  h.api.open();
  await h.formatter.onclick();
  assert.deepEqual(h.log.statuses, [["Could not open Automatic Filename Formatter.", "window failed"]]);
  assert.equal(h.isOpen(), false);
});

test("the cell context menu keeps itself inside the window and focuses the first enabled item", () => {
  const h = contextMenuHarness({ itemNames: ["edit", "copy", "paste", "remove"] });
  h.items[0].classList.add("hidden");
  h.items[1].disabled = true;
  h.api.show({ trackId: 1, key: "title" }, 900, 600);
  assert.equal(h.isOpen(), true);
  assert.equal(h.menu.style.left, "794px");
  assert.equal(h.menu.style.top, "394px");
  assert.equal(h.dom.document.activeElement, null, "focus waits for the next frame");
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.items[2]);

  h.api.close();
  h.api.show({ trackId: 1, key: "title" }, -20, 3);
  assert.equal(h.menu.style.left, "6px");
  assert.equal(h.menu.style.top, "6px");
  h.api.close();
  h.dom.window.innerWidth = 100;
  h.api.show({ trackId: 1, key: "title" }, 50, 50);
  assert.equal(h.menu.style.left, "6px", "a window narrower than the menu pins it to the left margin");
  assert.equal(h.menu.style.top, "50px");
});

test("a context menu click closes the menu, returns focus to the grid, then runs the action on the remembered cell", () => {
  const h = contextMenuHarness();
  h.api.show({ trackId: 2, key: "album" }, 10, 10);
  h.click("copy");
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.lookups, [[2, "album"]]);
  assert.deepEqual(h.log.actions, [["copy", { row: 1, key: "album" }]]);
  assert.deepEqual(h.log.order, ["action:copy:focus=grid:open=false"]);
  assert.equal(h.grid.focusCount, 1);
});

test("a context menu click without an action or a surviving track only closes the menu", () => {
  const h = contextMenuHarness();
  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.click(null);
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.actions, []);
  assert.equal(h.grid.focusCount, 1);

  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.present.delete(1);
  h.click("remove");
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.actions, [], "a removed track no longer receives the action");

  // After the menu closes, a late click cannot reuse the old cell.
  h.present.add(1);
  h.log.lookups.length = 0;
  h.click("remove");
  assert.deepEqual(h.log.lookups, []);
  assert.deepEqual(h.log.actions, []);
});

test("the cell context menu keyboard: arrows move focus, Escape and Tab close it and return focus to the grid", () => {
  const h = contextMenuHarness({ itemNames: ["edit", "copy", "paste"] });
  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.items[0]);
  h.menu.emit("keydown", keyEvent("ArrowDown"));
  assert.equal(h.dom.document.activeElement, h.items[1]);
  h.menu.emit("keydown", keyEvent("End"));
  assert.equal(h.dom.document.activeElement, h.items[2]);
  h.menu.emit("keydown", keyEvent("Home"));
  assert.equal(h.dom.document.activeElement, h.items[0]);

  const escape = keyEvent("Escape");
  h.menu.emit("keydown", escape);
  assert.equal(escape.prevented, true);
  assert.equal(h.isOpen(), false);
  assert.equal(h.dom.document.activeElement, h.grid);

  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.dom.runFrames();
  const tab = keyEvent("Tab");
  h.menu.emit("keydown", tab);
  assert.equal(tab.prevented, true, "Tab closes the menu instead of moving through its items");
  assert.equal(h.isOpen(), false);
  assert.equal(h.dom.document.activeElement, h.grid);
  assert.equal(h.grid.focusCount, 2);
});

test("the cell context menu keeps mouse clicks and closes when focus moves to another element", () => {
  const h = contextMenuHarness();
  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  // WebKit reports a null relatedTarget when a mousedown on a menu button clears focus.
  h.menu.emit("focusout", { relatedTarget: null });
  h.menu.emit("focusout", { relatedTarget: h.items[1] });
  assert.equal(h.isOpen(), true);
  h.menu.emit("focusout", { relatedTarget: fakeElement(h.dom) });
  assert.equal(h.isOpen(), false);
  assert.equal(h.grid.focusCount, 0, "moving focus elsewhere does not pull it back");
});

test("the cell context menu closes on outside presses and on window blur", () => {
  const h = contextMenuHarness();
  assert.deepEqual(h.dom.documentCapture("pointerdown"), [true], "the outside press is observed before cell handlers");
  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.dom.fireDocument("pointerdown", { target: targetWithin("#cell-context-menu") });
  assert.equal(h.isOpen(), true);
  h.dom.fireDocument("pointerdown", { target: targetWithin() });
  assert.equal(h.isOpen(), false);
  assert.equal(h.grid.focusCount, 0);

  h.api.show({ trackId: 1, key: "title" }, 10, 10);
  h.dom.fireWindow("blur", {});
  assert.equal(h.isOpen(), false);
  h.click("copy");
  assert.deepEqual(h.log.actions, [], "a menu closed by blur forgets its cell");
});

test("the column menu labels its item for the column's state and focuses it", () => {
  const h = columnMenuHarness();
  h.api.show({ field: "title", pinned: false }, 900, 690, h.grid);
  assert.equal(h.isOpen(), true);
  assert.equal(h.label.textContent, "Pin column");
  assert.equal(h.menu.style.left, "794px");
  assert.equal(h.menu.style.top, "654px");
  h.dom.runFrames();
  assert.equal(h.dom.document.activeElement, h.item);
  h.api.close();
  h.api.show({ field: "title", pinned: true }, 10, 10, h.grid);
  assert.equal(h.label.textContent, "Unpin column");
});

test("choosing the column menu item closes it, returns focus, then toggles the remembered column", () => {
  const h = columnMenuHarness();
  h.api.show({ field: "filename", pinned: false }, 10, 10, h.button);
  h.click("pin");
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.toggled, [["filename", true, true]], "the sort button has focus and the menu is closed before the toggle");
  assert.equal(h.button.focusCount, 1);

  h.click("pin");
  assert.equal(h.log.toggled.length, 1, "a late click cannot reuse the old column");
});

test("a column menu click without the pin action only closes the menu", () => {
  const h = columnMenuHarness();
  h.api.show({ field: "title", pinned: false }, 10, 10, h.grid);
  h.click(null);
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.toggled, []);
  assert.equal(h.grid.focusCount, 1);
});

test("column menu keyboard: Escape and Tab close it and return focus to where it opened", () => {
  for (const key of ["Escape", "Tab"]) {
    const h = columnMenuHarness();
    h.api.show({ field: "title", pinned: false }, 10, 10, h.button);
    h.dom.runFrames();
    const event = keyEvent(key);
    h.menu.emit("keydown", event);
    assert.equal(event.prevented, true, key);
    assert.equal(h.isOpen(), false, key);
    assert.equal(h.dom.document.activeElement, h.button, key);
    assert.deepEqual(h.log.toggled, [], key);
  }
});

test("the column menu closes on outside presses, window blur, and focus moving elsewhere", () => {
  const h = columnMenuHarness();
  h.api.show({ field: "title", pinned: false }, 10, 10, h.grid);
  h.dom.fireDocument("pointerdown", { target: targetWithin("#column-context-menu") });
  assert.equal(h.isOpen(), true, "a press inside the menu keeps it open");
  h.dom.fireDocument("pointerdown", { target: targetWithin() });
  assert.equal(h.isOpen(), false);

  h.api.show({ field: "title", pinned: false }, 10, 10, h.grid);
  h.dom.fireWindow("blur", {});
  assert.equal(h.isOpen(), false);
  assert.equal(h.grid.focusCount, 0, "a blurred window does not pull focus back");

  h.api.show({ field: "title", pinned: false }, 10, 10, h.grid);
  h.menu.emit("focusout", { relatedTarget: null });
  assert.equal(h.isOpen(), true, "a mouse press clears focus without leaving the menu");
  h.menu.emit("focusout", { relatedTarget: fakeElement(h.dom) });
  assert.equal(h.isOpen(), false);
});

test("a drop-down opens Vauta's menu instead of the system one, on its current choice", () => {
  const openers = [h => h.press(), ...["ArrowDown", "ArrowUp", " ", "Enter", "F4"].map(key => h => h.key(key))];
  for (const openMenu of openers) {
    const h = selectMenuHarness({ value: "Album" });
    assert.equal(openMenu(h).prevented, true, "the system menu stays closed");
    assert.equal(h.isOpen(), true);
    assert.equal(h.focused(), "Album");
    assert.equal(h.select.getAttribute("aria-expanded"), "true");
    assert.equal(h.menu.getAttribute("role"), "listbox");
    assert.equal(h.menu.getAttribute("aria-label"), "Find in");
    assert.deepEqual(h.menu.children.map(option => [option.getAttribute("role"), option.getAttribute("aria-selected")]),
      [["option", "false"], ["option", "false"], ["option", "true"], ["option", "false"]]);
  }
});

test("a disabled drop-down, another mouse button, and other keys leave the menu closed", () => {
  const h = selectMenuHarness();
  assert.equal(h.press({ button: 2 }).prevented, false);
  assert.equal(h.key("Tab").prevented, false);
  assert.equal(h.key("ArrowDown", { metaKey: true }).prevented, false);
  h.select.disabled = true;
  h.press();
  h.key(" ");
  assert.equal(h.isOpen(), false);
});

test("choosing an option returns focus, then sends one input and one change event", () => {
  const choices = [
    h => { h.menuKey("ArrowDown"); h.menuKey("Enter"); },
    h => { h.menuKey("ArrowDown"); h.menuKey(" "); },
    // A mouse sends both events; assistive technology sends only the click.
    h => { const option = h.option("Artist"); h.menuMouse("mouseup", option); h.menuMouse("click", option); },
    h => h.menuMouse("click", h.option("Artist")),
  ];
  for (const chooseArtist of choices) {
    const h = selectMenuHarness();
    h.press();
    chooseArtist(h);
    assert.equal(h.isOpen(), false);
    assert.equal(h.focused(), "select");
    assert.equal(h.select.value, "Artist");
    assert.deepEqual(h.log.events, ["input:Artist:true", "change:Artist:true"]);
    assert.equal(h.select.getAttribute("aria-expanded"), "false");
  }
});

test("choosing the current option closes the menu without a change event", () => {
  const h = selectMenuHarness();
  h.press();
  h.menuKey("Enter");
  assert.equal(h.isOpen(), false);
  assert.deepEqual(h.log.events, []);
});

test("Escape closes only the drop-down's menu", () => {
  const h = selectMenuHarness();
  assert.equal(h.windowKey("Escape").stopped, false, "a closed menu leaves Escape to Settings and Find");
  h.key(" ");
  h.menuKey("ArrowDown");
  const event = h.windowKey("Escape");
  assert.deepEqual([event.prevented, event.stopped], [true, true]);
  assert.equal(h.isOpen(), false);
  assert.equal(h.focused(), "select");
  assert.equal(h.select.value, "All fields");
});

test("a press outside, Tab, a window resize, or a dialog closes the menu and returns focus", () => {
  const closers = [h => h.pressOutside(), h => h.menuKey("Tab"), h => h.dom.fireWindow("resize"), h => h.dom.fireWindow("blur"), h => h.api.close()];
  for (const closeMenu of closers) {
    const h = selectMenuHarness();
    h.press();
    closeMenu(h);
    assert.equal(h.isOpen(), false);
    assert.equal(h.backdrop.classes.has("hidden"), true);
    assert.equal(h.focused(), "select");
    assert.deepEqual(h.log.events, []);
  }
});

test("the menu closes without taking focus back when focus moves elsewhere", () => {
  const h = selectMenuHarness();
  const elsewhere = fakeElement(h.dom, { name: "elsewhere" });
  h.press();
  h.menu.emit("focusout", { relatedTarget: h.option("Artist") });
  assert.equal(h.isOpen(), true, "moving between options keeps it open");
  elsewhere.focus();
  h.menu.emit("focusout", { relatedTarget: elsewhere });
  assert.equal(h.isOpen(), false);
  assert.equal(h.focused(), "elsewhere");
});

test("only scrolling something that holds the field closes the menu", () => {
  const h = selectMenuHarness();
  h.press();
  h.dom.fireDocument("scroll", { target: { contains: () => false } });
  assert.equal(h.isOpen(), true);
  h.dom.fireDocument("scroll", { target: { contains: node => node === h.select } });
  assert.equal(h.isOpen(), false);
});

test("the focus ring stays hidden after a mouse choice and returns after a keyboard one", () => {
  const h = selectMenuHarness();
  h.press();
  h.menuMouse("mouseup", h.option("Artist"));
  assert.equal(h.select.dataset.pointerFocus, "");
  delete h.select.dataset.pointerFocus;
  h.press();
  h.menuKey("ArrowDown");
  h.menuKey("Enter");
  assert.equal(Object.hasOwn(h.select.dataset, "pointerFocus"), false);
  h.press();
  h.menuKey("Tab");
  assert.equal(Object.hasOwn(h.select.dataset, "pointerFocus"), false, "Tab is a key too");
});

test("typing jumps to an option, and Space continues a typed name", () => {
  const h = selectMenuHarness();
  h.key(" ");
  for (const [index, letter] of [..."album a"].entries()) h.menuKey(letter, { timeStamp: 5000 + index });
  assert.equal(h.focused(), "Album Artist");
  assert.equal(h.isOpen(), true);
  h.menuKey(" ", { timeStamp: 9000 });
  assert.equal(h.select.value, "Album Artist", "after a pause, Space chooses");
});

test("Space right after typing chooses when no option's name continues with a space", () => {
  const h = selectMenuHarness({ labels: ["Spotify", "Apple Music"] });
  h.key(" ");
  h.menuKey("a", { timeStamp: 5000 });
  h.menuKey(" ", { timeStamp: 5200 });
  assert.equal(h.isOpen(), false);
  assert.equal(h.select.value, "Apple Music");
});

test("releasing a drag outside cancels the menu, but releasing the opening click does not", () => {
  const h = selectMenuHarness();
  h.press();
  h.releaseOutside(160, 65);
  assert.equal(h.isOpen(), true, "the release over the field belongs to the opening click");
  h.releaseOutside(600, 400);
  assert.equal(h.isOpen(), false);
  assert.equal(h.focused(), "select");
  assert.deepEqual(h.log.events, []);
});

test("disabled options are skipped and cannot be chosen", () => {
  const h = selectMenuHarness({ disabled: ["Artist"] });
  h.press();
  assert.equal(h.option("Artist").getAttribute("aria-disabled"), "true");
  h.menuKey("ArrowDown");
  assert.equal(h.focused(), "Album");
  h.menuMouse("mousemove", h.option("Artist"), { clientX: 1, clientY: 1 });
  h.menuMouse("mousemove", h.option("Artist"), { clientX: 1, clientY: 2 });
  assert.equal(h.focused(), "Album");
  h.menuMouse("mouseup", h.option("Artist"));
  assert.equal(h.isOpen(), true);
  assert.equal(h.select.value, "All fields");
});

test("the highlight follows the pointer but not a scroll beneath it", () => {
  const h = selectMenuHarness();
  h.press();
  h.menuMouse("mousemove", h.option("Album"), { clientX: 5, clientY: 89 });
  assert.equal(h.focused(), "All fields", "a menu opening under a still pointer keeps its highlight");
  h.menuMouse("mousemove", h.option("Album"), { clientX: 5, clientY: 90 });
  assert.equal(h.focused(), "Album");
  h.menuKey("ArrowDown");
  h.menuMouse("mousemove", h.option("Artist"), { clientX: 5, clientY: 90 });
  assert.equal(h.focused(), "Album Artist");
});

test("reopening reads the drop-down's current options and value", () => {
  const h = selectMenuHarness();
  h.press();
  h.pressOutside();
  h.select.options = [{ value: "Genre", textContent: "Genre", disabled: false }];
  h.select.value = "Genre";
  h.press();
  assert.deepEqual(h.menu.children.map(option => option.textContent), ["Genre"]);
  assert.equal(h.focused(), "Genre");
});

test("main.js gives every drop-down the menu, and closes it before showing a dialog", () => {
  const selects = ["one", "two"];
  const installed = [];
  const context = {
    document: { querySelectorAll: selector => (selector === "select" ? selects : []) }, window: {},
    installSelectMenu: options => { installed.push(options.select); return { close() {} }; },
  };
  runMainSlices(context, ["const selectMenus = ", "// Reserve Escape for editor actions"]);
  assert.deepEqual(installed, selects);
});
