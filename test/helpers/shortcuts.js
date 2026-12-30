import { runMainSlices } from "./main-slices.js";

// Runs main.js's real global Cmd or Ctrl keydown handler against fakes.
// `calls` records every command the handler triggers, in order.
export function shortcutHarness({ editing = null, savingChanges = false, revertingSelection = false, modalOpen = false, coverPreviewOpen = false, startupRecoveryBlocked = false, shortcutsOpen = false, isMacOS = true } = {}) {
  const calls = [];
  let handler;
  const context = {
    isMacOS, startupRecoveryBlocked, savingChanges, revertingSelection,
    state: { editing, tracks: [], selected: { selectAll() {} } },
    document: {
      addEventListener: (type, callback) => { if (type === "keydown") handler = callback; },
      querySelector: selector => {
        if (selector === ".modal:not(.hidden)") return modalOpen || coverPreviewOpen || shortcutsOpen ? {} : null;
        if (selector === ".modal:not(.hidden):not(#shortcuts-modal)") return modalOpen || coverPreviewOpen ? {} : null;
        return null;
      },
    },
    $: selector => ({ click: () => calls.push(`click ${selector}`), focus() {} }),
    undoAction: { click: () => calls.push("undo") },
    redoAction: { click: () => calls.push("redo") },
    saveButton: { click: () => calls.push("save") },
    find: { open: options => calls.push(`find:${options.replace}`) },
    openMusic: () => calls.push("open"),
    invalidateSelectionBounds() {}, refreshSelection() {}, editable: ["title"],
    coverPreviewIsTopmost: () => coverPreviewOpen && !modalOpen,
    toggleShortcuts: () => calls.push("shortcuts"),
    restoreCoverPreviewSelection: () => calls.push("restore preview selection"),
  };
  runMainSlices(context, [
    'document.addEventListener("keydown", event => {\n  if (!(event.metaKey || event.ctrlKey) || startupRecoveryBlocked) return;',
    "function handleSelectionEscape(",
  ], ["function isShortcutsKey(", "showShortcutsAction.onclick ="]);
  const press = (key, init = {}) => {
    const event = { key, metaKey: true, ctrlKey: false, shiftKey: false, target: { closest: () => null }, prevented: false, preventDefault() { this.prevented = true; }, ...init };
    handler(event);
    return event;
  };
  return { calls, press };
}
