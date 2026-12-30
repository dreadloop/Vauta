import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as trackState from "../../track-state.js";
import { installDialogDismissal } from "../../dialogs.js";
import { sourceSection } from "./source-section.js";

const main = await readFile(new URL("../../main.js", import.meta.url), "utf8");

// Runs the shipped close, queued-close, save-error dismissal, and external
// filename rename listeners from main.js against fakes. The editor flags live on
// the context the way main.js keeps them, so a test changes them as the rest of
// the editor would. The slices stay in main.js because they share its save, edit,
// and revert state.
export function closeFlowHarness({ tracks = [], saveErrorsOpen = false, listenError = null } = {}) {
  const elements = new Map();
  const events = [];
  const handlers = new Map();
  const modal = (selector, hidden) => {
    const classes = new Set(hidden ? ["hidden"] : []);
    const presses = [];
    return {
      selector, classes, classList: { contains: value => classes.has(value) },
      addEventListener: (_type, listener) => presses.push(listener), press: event => presses.forEach(listener => listener(event)),
    };
  };
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, { selector });
    return elements.get(selector);
  };
  elements.set("#save-error-modal", modal("#save-error-modal", !saveErrorsOpen));
  elements.set("#close-modal", modal("#close-modal", true));

  const openModals = () => ["#save-error-modal", "#close-modal"].map($).filter(({ classes }) => !classes.has("hidden"));
  const keydown = [];
  const toolsItem = { disabled: false };
  const state = { tracks, undo: [], redo: [], trackPaths: new Set() };
  const context = vm.createContext({
    ...trackState, $, state, events, saveErrorModal: $("#save-error-modal"),
    savingChanges: false, saveWaiting: false, revertingSelection: false, filenameRenameInProgress: false,
    pendingEditOperations: new Set(), saveFailureRecords: [{}], saveRemovalIds: new Set(["x"]),
    selectionControlsCacheValid: true,
    finishActiveEdit: () => true,
    status: text => events.push(["status", text]),
    statusError: (message, error) => events.push(["statusError", message, String(error)]),
    showModal: target => { events.push(["showModal", target.selector]); target.classes?.delete("hidden"); },
    hideModal: target => { events.push(["hideModal", target.selector]); target.classes?.add("hidden"); },
    invoke: async (command, args) => { events.push(["invoke", command, JSON.parse(JSON.stringify(args ?? null))]); },
    listenWithRetry: (name, handler) => { handlers.set(name, handler); return listenError && name !== "exit-requested" ? Promise.reject(listenError) : Promise.resolve(); },
    enforceHistoryBudget() {}, invalidateCells() {}, applyColumnWidths() {}, render() { events.push(["render"]); },
    updateControls() { events.push(["updateControls"]); },
    find: { invalidateSearchText() {}, refreshResults() {} },
    dirtyCounter: { bump() {} }, filenameContentWidthCache: { invalidate() {} },
    startupOpen: { drainDeferredOpenPaths: async () => { events.push(["drainDeferredOpenPaths"]); } },
    installDialogDismissal, document: { addEventListener: (_type, listener) => keydown.push(listener), querySelectorAll: () => openModals() },
    toolsMenu: { querySelector: () => toolsItem },
    console,
  });
  const run = code => vm.runInContext(code, context);
  run(sourceSection(main, "let closeRequestedAfterSave = false;", "const pendingSaveProgress"));
  run(sourceSection(main, "let closePromptOpen = false;", '$("#close-cancel").onclick'));
  run(sourceSection(main, 'void listenWithRetry("exit-requested"', 'void listenWithRetry("settings-requested"'));
  run(sourceSection(main, 'void listenWithRetry("formatter-paths-request"', "const windowChrome"));

  return {
    context, events, state, run, $, toolsItem,
    closeQueued: () => run("closeRequestedAfterSave"),
    requestClose: () => run("requestAppClose()"),
    continueQueuedClose: () => run("continueQueuedClose()"),
    press: key => {
      const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      keydown.forEach(listener => listener(event));
      return event;
    },
    dismissSaveErrors: () => $("#close-save-errors").onclick(),
    fire: (name, payload) => handlers.get(name)({ payload }),
    hasListener: name => handlers.has(name),
    statuses: () => events.filter(event => event[0] === "status").map(event => event[1]),
    quits: () => events.filter(event => event[0] === "invoke" && event[1] === "quit_application").length,
    declines: () => events.filter(event => event[0] === "invoke" && event[1] === "decline_quit").length,
    promptShown: () => events.some(event => event[0] === "showModal" && event[1] === "#close-modal"),
  };
}
