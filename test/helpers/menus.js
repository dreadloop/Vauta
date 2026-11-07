import { installCellContextMenu, installColumnContextMenu, installToolsMenu } from "../../menus.js";
import { createFakeDom, fakeElement, menuItem } from "./fake-dom.js";

// The Tools menu with fakes for what main.js injects. The trigger and every item
// sit inside .tools-toolbar, as they do in index.html.
export function toolsMenuHarness({ invoke: handleInvoke = async () => {}, itemCount = 3 } = {}) {
  const dom = createFakeDom();
  const trigger = fakeElement(dom, { name: "trigger", within: [".tools-toolbar"] });
  trigger.setAttribute("aria-expanded", "false");
  const formatter = menuItem(dom, "formatter", { within: [".tools-toolbar"] });
  const items = [formatter, ...Array.from({ length: itemCount - 1 }, (_, index) => menuItem(dom, `item-${index + 1}`, { within: [".tools-toolbar"] }))];
  const menu = fakeElement(dom, {
    hidden: true, items, selectors: new Map([['[data-tool="filename-formatter"]', formatter]]),
  });
  const log = { closedFind: 0, invokes: [], statuses: [], order: [] };
  const api = installToolsMenu({
    document: dom.document, window: dom.window, trigger, menu,
    closeFindMenu: () => { log.closedFind += 1; },
    invoke: async command => {
      log.invokes.push(command);
      log.order.push(`invoke:${menu.classes.has("hidden") ? "closed" : "open"}`);
      return handleInvoke(command);
    },
    statusError: (fallback, error) => log.statuses.push([fallback, error.message]),
  });
  return {
    dom, trigger, menu, items, formatter, log, api,
    isOpen: () => !menu.classes.has("hidden"),
    expanded: () => trigger.getAttribute("aria-expanded"),
    click: () => {
      const event = { stopped: false, stopPropagation() { this.stopped = true; } };
      trigger.onclick(event);
      return event;
    },
  };
}

// The cell context menu with a grid that records focus and a target table that
// stands in for the track list.
export function contextMenuHarness({ tracks = [1, 2], itemNames = ["edit", "copy", "paste", "remove"] } = {}) {
  const dom = createFakeDom();
  const grid = fakeElement(dom, { name: "grid" });
  const items = itemNames.map(name => menuItem(dom, name, { dataset: { action: name } }));
  const menu = fakeElement(dom, { hidden: true, items });
  menu.offsetWidth = 200;
  menu.offsetHeight = 300;
  const log = { actions: [], lookups: [], order: [] };
  const present = new Set(tracks);
  const api = installCellContextMenu({
    document: dom.document, window: dom.window, menu, grid,
    targetForTrackId(trackId, key) {
      log.lookups.push([trackId, key]);
      return present.has(trackId) ? { row: trackId - 1, key } : null;
    },
    runAction(action, target) {
      log.order.push(`action:${action}:focus=${dom.document.activeElement === grid ? "grid" : "other"}:open=${!menu.classes.has("hidden")}`);
      log.actions.push([action, target]);
    },
  });
  const clickOn = action => ({
    target: { closest: selector => { if (selector !== "button") throw new Error(`Unexpected selector ${selector}`); return action === null ? null : { dataset: { action } }; } },
  });
  return {
    dom, grid, menu, items, log, api, present, clickOn,
    isOpen: () => !menu.classes.has("hidden"),
    click: action => menu.emit("click", clickOn(action)),
  };
}

// The column header menu: one Pin item whose label the menu sets on show.
export function columnMenuHarness() {
  const dom = createFakeDom();
  const grid = fakeElement(dom, { name: "grid" });
  const button = fakeElement(dom, { name: "sort button" });
  const item = menuItem(dom, "pin", { dataset: { action: "pin" } });
  const label = fakeElement(dom, { name: "label" });
  const menu = fakeElement(dom, { hidden: true, items: [item], selectors: new Map([["[data-label]", label]]) });
  menu.offsetWidth = 200;
  menu.offsetHeight = 40;
  const log = { toggled: [] };
  const api = installColumnContextMenu({
    document: dom.document, window: dom.window, menu,
    togglePin: field => log.toggled.push([field, dom.document.activeElement === grid || dom.document.activeElement === button, menu.classes.has("hidden")]),
  });
  return {
    dom, grid, button, item, label, menu, log, api,
    isOpen: () => !menu.classes.has("hidden"),
    click: action => menu.emit("click", { target: { closest: () => (action === null ? null : { dataset: { action } }) } }),
  };
}
