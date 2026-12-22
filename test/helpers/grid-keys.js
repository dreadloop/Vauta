import { isImeKey } from "../../track-state.js";
import { runMainSlices } from "./main-slices.js";

// Runs main.js's real grid keydown handler and row-order helpers against fakes.
// Calls to selection, edit, and menu functions are recorded as plain arrays.
export const gridEditable = ["coverPath", "title", "artist", "album", "filename"];

export function gridHarness({ selected = null, scrollTop = 0, scrollLeft = 0, rows = 10, editing = null, selectionAnchor = selected, activeCell = selected, visibleRows = 5 } = {}) {
  const calls = [];
  // Clone into this realm so deepEqual does not compare vm-realm prototypes.
  const record = (...args) => calls.push(JSON.parse(JSON.stringify(args)));
  let handler;
  const headers = gridEditable.map((_, index) => ({ offsetLeft: index * 100, offsetWidth: 100 }));
  const context = {
    editable: gridEditable,
    isImeKey,
    rowHeight: 44,
    HEADER_HEIGHT: 32,
    viewportHeight: () => 32 + 44 * visibleRows,
    activeCell,
    selectionAnchor,
    savingChanges: false,
    revertingSelection: false,
    state: {
      editing,
      tracks: Array.from({ length: rows }, (_, id) => ({ id })),
      selected: { size: selected ? 1 : 0, hasCell: () => Boolean(selected) },
    },
    grid: { scrollTop, scrollLeft },
    table: { tHead: { rows: [{ cells: [{}, ...headers] }] } },
    $: () => ({ addEventListener: (_type, callback) => { handler = callback; } }),
    selectedTargets: () => (selected ? [selected] : []),
    selectedCells: () => [],
    selectCell: (...args) => record("selectCell", ...args),
    selectRange: (...args) => record("selectRange", ...args),
    revealRow: () => false,
    revealColumn: column => record("revealColumn", column),
    render() {},
    editCell: (...args) => record("editCell", ...args),
    clearCells: () => record("clearCells"),
    openContextMenuForActiveCell: target => record("contextMenu", target),
    previewCoverArt: (track, options) => record("previewCoverArt", track.id, options),
    body: { querySelector: () => null },
  };
  runMainSlices(context,
    ["function nextCellInRowOrder(", "function commitInputBlur("],
    ["function firstVisibleCell()", "async function copyCoverToSystemClipboard("]);
  const press = (key, init = {}) => {
    const event = { key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, prevented: false, preventDefault() { this.prevented = true; }, ...init };
    handler(event);
    return event;
  };
  return { calls, press, context };
}
