import { installZoomControls } from "./zoom.js";
import { createWindowChrome } from "./window-chrome.js";
import { installToolbarFit } from "./toolbar-fit.js";
import { artworkDropTarget, createArtworkDropPreview, installArtworkDrop, resolveArtworkDragCoordinates } from "./artwork-drop.js";
import { installStartupOpen } from "./startup-open.js";
import { createCoverStore } from "./cover-store.js";
import { installCellContextMenu, installColumnContextMenu, installToolsMenu } from "./menus.js";
import { installFindReplace } from "./find-replace.js";
import { renderShortcutSheet, shortcutKeys } from "./shortcuts.js";
import { installCustomLayoutDialog } from "./custom-layout.js";
import { installSettingsPanel, saveCustomLayoutFields, savePinnedColumn, saveTagLayout, storedCustomLayoutFields, storedPinnedColumn, storedRowSize, storedTagLayout } from "./settings-panel.js";
import { acknowledgeTrackSave, adjustableColumnNames, fittedColumnWidth, rowNumberWidth, applyFilenameRenameMappings, applyTrackChange, authoritativeRetryTargets, centeredRowScrollTop, changedCellCount, columnLayout, columnWidthDefaults, columnWidthMinimums, coverPathsInAction, createCellSelection, createDirtyCounter, createFilenameContentWidthCache, createSessionTextBudget, createTrackChange, currentCoverKey, editedText, embeddedArtworkKey, errorDetails, errorPresentation, fieldMaskIncludes, fieldsForTagLayout, filenameForTrack, filenameStem, invalidateHistoryAction, invalidateTrackCells as markInvalidatedCells, isImeKey, mergeSaveFailures, mergeSortedTracks, mergeTrackUpdates, nextSortState, normalizeTrackValues, clipboardMatrix, parseClipboardText, pasteTrackUpdates, pasteValueError, pinCoversColumns, pinnableColumns, pinnedRevealScrollLeft, pinPlacement, planOriginalCoverPreservation, rebuildTrackIndexes as rebuildIndexes, removalWarning, removeTracksForAction, renameRemovalHistory, rowSizes, restorableRemovalEntries, restoreTracksForAction, revertableSelectionCount, revertTrackUpdates, rowCopyCoverTracks, rowCopyMatchesClipboard, sanitizeAdjustableColumnWidths, sanitizeTagLayout, savedValues, searchableFieldsForTagLayout, selectionBounds, selectionControlState, selectionRectangleDelta, selectionRowAtPoint, serializeSelectedText, shouldRefreshVisibleRange, shouldReplaceCellContent, tagFieldDefinitions, togglePinnedColumn, trackFileIdentity, trackTarget, trimHistory, visibleRowRange } from "./track-state.js";

const tauri = window.__TAURI__;
if (!tauri) throw new Error("Vauta must run inside the Tauri desktop app.");
const { invoke, convertFileSrc } = tauri.core;
const getCurrentWindow = tauri.window.getCurrentWindow;
const appWindow = getCurrentWindow();

const settingsStorage = () => localStorage;
let tagLayout = storedTagLayout(settingsStorage);
// The row size is applied before the first render so rows never resize under the user.
let rowSize = storedRowSize(settingsStorage);
document.documentElement.dataset.rowSize = rowSize;
// null until the Custom layout's columns are first changed; Custom shows the
// Apple Music columns until then.
let customLayout = storedCustomLayoutFields(settingsStorage);
let editable = [...fieldsForTagLayout(tagLayout, customLayout)];
let searchable = [...searchableFieldsForTagLayout(tagLayout, customLayout)];
const state = { tracks: [], trackPaths: new Set(), tracksById: new Map(), rowsByTrackId: new Map(), selected: createCellSelection(editable), editing: null, sort: { column: null, direction: 0 }, undo: [], redo: [], nextTrackId: 0, nextOriginalIndex: 0, loadingJobs: new Map(), saveErrors: new Map() };
const sessionTextBudget = createSessionTextBudget();
const MAX_SESSION_TRACKS = 50_000;
let selectionAnchor = null;
let selectionRect = null;
let selectionDrag = false;
let selectionAdditiveDrag = false;
let selectionDragMoved = false;
let ignoreGridClick = false;
let selectionPointer = null;
let selectionPointerId = null;
let selectionDragOrigin = null;
let selectionDragStartScrollTop = null;
let selectionPaintFrame = null;
let selectionControlsFrame = null;
let activeCell = null;
// Set once the cover preview is installed; render() calls it so an open preview follows edits.
let syncOpenCoverPreview = () => {};
let filenameRenameInProgress = false;
let startupRecoveryBlocked = true;
let selectionBoundsCache = null;
let selectionBoundsCacheValid = false;
let selectionControlsCache = null;
let selectionControlsCacheValid = false;
let trackStructureVersion = 0;
let renderedStructureVersion = -1;
let renderedRange = { start: 0, end: 0 };
let cachedViewportHeight = null;
let renderedRowsByIndex = new Map();
let renderedRowsByTrackId = new Map();
let virtualRenderFrame = null;
const invalidatedCells = new Map();
let lastCellPointerDown = null;
let pendingCellSelection = null;
const $ = (selector) => document.querySelector(selector);
const toolsMenuAction = $("#tools-menu-action");
const toolsMenu = $("#tools-menu");
const findMenu = $("#find-menu");
const selectionCount = $("#selection-count");
const settingsAction = $("#settings-action");
const settingsPanel = $("#settings-panel");
// Edit… applies only to the Custom layout, so its row shows only then.
const customLayoutRow = $("#custom-layout-row");
const darkMode = $("#dark-mode");
const tagLayoutControl = $("#tag-layout");
const saveButton = $("#save-all");
const saveLabel = $("#save-label");
const dirtyCount = $("#dirty-count");
const dirtyCounter = createDirtyCounter();
let desiredDocumentEdited = false;
let appliedDocumentEdited = null;
let documentEditedSyncRunning = false;

async function syncDocumentEdited(edited) {
  if (!navigator.platform.startsWith("Mac")) return;
  desiredDocumentEdited = edited;
  if (documentEditedSyncRunning) return;
  documentEditedSyncRunning = true;
  try {
    // Retain only the latest state while one native update is in flight.
    while (desiredDocumentEdited !== appliedDocumentEdited) {
      const submitted = desiredDocumentEdited;
      try {
        await invoke("set_document_edited", { edited: submitted });
        appliedDocumentEdited = submitted;
      } catch (error) {
        console.error("Could not update the unsaved-change indicator:", error);
        // Leave the last acknowledgement intact so the next control refresh
        // retries. A newer state can still be applied immediately.
        if (desiredDocumentEdited === submitted) break;
      }
    }
  } finally {
    documentEditedSyncRunning = false;
  }
}

const undoAction = $("#undo-action");
const redoAction = $("#redo-action");
const cleanList = $("#clean-list");
const openDirectory = $("#open-directory");
const openMusicEmpty = $("#open-music-empty");
const pickFilesEmpty = $("#pick-files-empty");
const pickFoldersEmpty = $("#pick-folders-empty");
const trackCount = $("#track-count");
const dropZone = $("#drop-zone");
const statusEl = $("#status");
const progressModal = $("#progress-modal");
const progressCard = $("#progress-card");
const progressBar = $("#progress-bar");
const progressText = $("#progress-text");
const saveErrorModal = $("#save-error-modal");
const removeModal = $("#remove-modal");

const importDetailsButton = $("#import-details");
const MAX_IMPORT_ISSUE_DETAILS = 100;
const emptyImportIssueCounts = () => ({ unsupported: 0, duplicate: 0, access: 0, tagRead: 0 });
let importIssueReport = null;
let statusErrorReport = null;
const body = $("#track-grid tbody");
const grid = $("#grid-wrap");
const table = $("#track-grid");
// The observer runs before the next paint, so joins never lag the selection.
// Its own class changes trigger one more pass, which changes nothing and ends.
new MutationObserver(() => { refreshSelectionJoins(); refreshEditPreview(); }).observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
const artworkDropPreview = createArtworkDropPreview({
  schedule: scheduleUiCallback,
  cancel: cancelUiCallback,
  blocked: artworkDropBlocked,
  targetAtPoint: artworkHoverTarget,
  resolvePosition: position => resolveArtworkDragCoordinates({ document, navigator, window }, position),
});
const contextMenu = $("#cell-context-menu");
const gridSymbols = new Map([...$("#grid-symbols").content.children].map(symbol => [symbol.dataset.symbol, symbol]));
const gridSymbol = name => gridSymbols.get(name).cloneNode(true);
const coverUndoModal = $("#cover-undo-modal");
let pendingCoverConfirmation = null;
const previewContextAction = contextMenu.querySelector('[data-action="preview"]');
const extractCoverContextAction = contextMenu.querySelector('[data-action="extract-cover"]');
const copyContextAction = contextMenu.querySelector('[data-action="copy"]');
const pasteContextAction = contextMenu.querySelector('[data-action="paste"]');
const revertContextAction = contextMenu.querySelector('[data-action="revert"]');
const clearContextAction = contextMenu.querySelector('[data-action="clear"]');
const removeContextAction = contextMenu.querySelector('[data-action="remove"]');
const clearContextSeparator = contextMenu.querySelector('[data-section="clear"]');
// Virtual scrolling needs the height in pixels; styles.css draws the same height
// from --row-height for the current html[data-row-size].
let rowHeight = rowSizes[rowSize].rowHeight;
const HEADER_HEIGHT = 28;
const SELECTION_DRAG_THRESHOLD = 3;
const MIN_ROW_OVERSCAN = 24;
const VIEWPORT_OVERSCAN_MULTIPLIER = 3;
const status = (text, tone = "") => {
  if (tone) statusEl.dataset.tone = tone;
  else delete statusEl.dataset.tone;
  statusEl.textContent = text;
  statusEl.title = text;
  importIssueReport = null;
  statusErrorReport = null;
  importDetailsButton.classList.add("hidden");
};
function statusError(fallback, error) {
  const presentation = errorPresentation(error, fallback);
  presentStatusError(presentation.message, presentation.detail);
}
function presentStatusError(message, detail = "") {
  const diagnostic = errorDetails(detail);
  status(message);
  if (diagnostic && diagnostic.replace(/\.$/, "") !== message.replace(/\.$/, "")) {
    statusErrorReport = { message, detail: diagnostic };
    statusEl.title = diagnostic;
    importDetailsButton.classList.remove("hidden");
  }
}
function appendErrorDetail(parent, presentation) {
  if (!presentation.detail || presentation.detail.replace(/\.$/, "") === presentation.message.replace(/\.$/, "")) return;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const text = document.createElement("p");
  details.className = "error-diagnostic";
  summary.textContent = "Details";
  text.textContent = presentation.detail;
  details.append(summary, text);
  parent.append(details);
}
async function listenWithRetry(eventName, handler) {
  try {
    return await tauri.event.listen(eventName, handler);
  } catch (firstError) {
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      return await tauri.event.listen(eventName, handler);
    } catch (error) {
      const labels = {
        "track-load-progress": "import progress", "track-save-progress": "save progress",
        "open-paths": "file opening", "open-paths-rejected": "file-opening limit",
        "recovery-required": "recovery", "artwork-drag-hint": "artwork drag",
        "exit-requested": "Quit", "formatter-paths-request": "open-file list",
        "filename-rename-started": "filename rename", "filename-rename-finished": "filename rename",
        "settings-requested": "Settings",
      };
      const label = labels[eventName] || "app";
      throw new Error(`Could not receive ${label} updates: ${errorDetails(error || firstError)}`);
    }
  }
}
const {
  queueTempCoverCleanup, registerActiveTempCoverPath, retainActiveTempCoverPath, releaseActiveTempCoverPath,
  historyActionTouchesDeletingCover, cancelStaleCoverPreviewLoads, forgetTrackCoverLoads,
  ensureTrackCover, ensureTrackCoverPreview, preserveOriginalCovers, loadSavedCoverPaths,
} = createCoverStore({
  invoke, status, getSession: () => state,
  invalidateCells, scheduleVirtualRender,
});
function statusWithImportIssues(text, counts, issues) {
  status(text);
  importIssueReport = { counts: { ...counts }, issues: issues.slice(0, MAX_IMPORT_ISSUE_DETAILS) };
  importDetailsButton.classList.remove("hidden");
}
let modalReturnFocus = null;
function modalFocusableElements(modal) {
  return [...modal.querySelectorAll('button:not([disabled]), summary, [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(element => !element.disabled && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible");
}
function showModal(modal, explicitReturnFocus = null) {
  const returnFocus = explicitReturnFocus || (settingsPanel.contains(document.activeElement) ? settingsAction : document.activeElement);
  closeSettingsPanel();
  modalReturnFocus ||= returnFocus;
  modal.classList.remove("hidden");
  requestAnimationFrame(() => {
    if (modal.classList.contains("hidden")) return;
    const focusable = modalFocusableElements(modal);
    // A dialog can start focus on a non-tabbable container, such as the cover
    // preview's card, so no button shows a focus ring when it opens.
    const container = modal.querySelector('[data-initial-focus][tabindex="-1"]');
    (focusable.find(element => element.hasAttribute("data-initial-focus")) || container || focusable[0])?.focus();
  });
}
function hideModal(modal) {
  modal.classList.add("hidden");
  if (document.querySelector(".modal:not(.hidden)")) return;
  const returnFocus = modalReturnFocus;
  modalReturnFocus = null;
  returnFocus?.focus?.();
}
function trapModalFocus(event) {
  const modal = [...document.querySelectorAll(".modal:not(.hidden)")].at(-1);
  if (!modal || event.key !== "Tab") return;
  const focusable = modalFocusableElements(modal);
  if (!focusable.length) { event.preventDefault(); return; }
  const index = focusable.indexOf(document.activeElement);
  const next = event.shiftKey ? (index <= 0 ? focusable.length - 1 : index - 1) : (index === focusable.length - 1 ? 0 : index + 1);
  event.preventDefault(); focusable[next].focus();
}
document.addEventListener("keydown", trapModalFocus, true);
const assetUrl = (path) => path ? convertFileSrc(path) : "";
function savedColumnWidths() {
  try {
    const saved = JSON.parse(localStorage.getItem("vauta-column-widths") || "{}");
    return sanitizeAdjustableColumnWidths(saved);
  } catch {
    return {};
  }
}
const adjustableColumnWidths = {
  ...Object.fromEntries(adjustableColumnNames.map(column => [column, columnWidthDefaults[column]])),
  ...savedColumnWidths(),
};

function displayValue(track, key) { return key === "filename" ? filenameStem(track.filename) : track[key] || ""; }
// A cell shows one line, so each line break appears as a return symbol.
function cellText(track, key) { return displayValue(track, key).replace(/\r\n|\r|\n/g, " ↵ "); }

function invalidateSelectionBounds() { selectionBoundsCacheValid = false; selectionControlsCacheValid = false; }
function invalidateCells(trackId, fields = null) { markInvalidatedCells(invalidatedCells, trackId, fields); }
function rebuildTrackIndexes({ trackPaths = true } = {}) {
  rebuildIndexes(state.tracks, state.tracksById, state.rowsByTrackId);
  if (trackPaths) state.trackPaths = new Set(state.tracks.map(track => trackFileIdentity(track)));
  invalidateSelectionBounds();
  trackStructureVersion += 1;
}

let columnElements = new Map();
const columnResizers = new Map();
let cancelColumnResize = null;

const cellFont = "13px -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Segoe UI\", system-ui, sans-serif";
let measureCanvas = null;
let measureContext = null;
function measureCellText(text) {
  if (!measureCanvas) {
    measureCanvas = document.createElement("canvas");
    measureContext = measureCanvas.getContext("2d");
    measureContext.font = cellFont;
  }
  return measureContext.measureText(text).width;
}
const filenameContentWidthCache = createFilenameContentWidthCache(measureCellText);
function measureFilenameContentWidth() { return filenameContentWidthCache.widthOf(state.tracks); }

// The pinned column is stored by field and applied through classes on the table.
// activePin is null while nothing is pinned, the layout lacks the column, or the
// column is too wide to leave room for the others. The setting and glyph remain.
let pinnedColumn = storedPinnedColumn(settingsStorage);
let activePin = null;
function updatePinDivider() {
  table.classList.toggle("pin-covering", pinCoversColumns(activePin, grid.scrollLeft, grid.clientWidth));
}
function applyPinnedColumn(widths) {
  activePin = pinPlacement({ pinned: pinnedColumn, fields: editable, widths, gridWidth: grid.clientWidth });
  for (const field of pinnableColumns) {
    table.classList.toggle(`pin-${field}`, activePin?.field === field);
    table.querySelector(`th[data-column="${tagFieldDefinitions[field].column}"]`)?.toggleAttribute("data-pinned", pinnedColumn === field);
  }
  updatePinDivider();
}
function togglePinnedField(field) {
  pinnedColumn = togglePinnedColumn(pinnedColumn, field);
  savePinnedColumn(settingsStorage, pinnedColumn);
  applyColumnWidths();
}
function applyColumnWidths() {
  const contentWidth = measureFilenameContentWidth();
  const layout = columnLayout({ adjustableWidths: adjustableColumnWidths, availableWidth: grid.clientWidth, fields: editable, filenameContentWidth: contentWidth, rowCount: state.tracks.length });
  columnElements.forEach((element, column) => { element.style.width = `${layout.widths[column]}px`; });
  table.style.width = `${layout.tableWidth}px`;
  applyPinnedColumn(layout.widths);
  columnResizers.forEach((handle, column) => handle.setAttribute("aria-valuenow", String(adjustableColumnWidths[column])));
}
function persistColumnWidths() {
  const activeColumns = new Set([
    "row",
    ...editable.map(field => tagFieldDefinitions[field]?.column).filter(column => adjustableColumnNames.includes(column)),
  ]);
  const activeWidths = Object.fromEntries(
    [...activeColumns].map(column => [column, adjustableColumnWidths[column]]),
  );
  try {
    localStorage.setItem("vauta-column-widths", JSON.stringify({ ...savedColumnWidths(), ...activeWidths }));
  } catch (error) {
    console.warn("Could not save column widths", error);
  }
}
function resizeColumn(column, width, { persist = false } = {}) {
  adjustableColumnWidths[column] = Math.max(columnWidthMinimums[column], width);
  applyColumnWidths();
  if (persist) persistColumnWidths();
}
// Double-clicking a column edge, or Enter on a focused edge, fits the column to
// the widest value in the whole list, not only the rows on screen.
function fitColumn(column) {
  if (column === "row") {
    resizeColumn(column, rowNumberWidth(state.tracks.length), { persist: true });
    return;
  }
  const field = editable.find(key => tagFieldDefinitions[key]?.column === column);
  if (!field) return;
  const header = table.querySelector(`th[data-column="${column}"]`);
  // The header button fills its cell, so its own width is the column's. Its
  // label's scroll width is the text's natural width; the rest is the button's
  // padding, gap, and sort arrow, and the cell's padding and grid line.
  const button = header?.querySelector(".column-sort");
  const label = button?.querySelector(".column-sort-label");
  let headerWidth = 0;
  if (button && label) {
    const buttonStyle = getComputedStyle(button), headerStyle = getComputedStyle(header);
    const arrow = button.querySelector(".sort-indicator")?.getBoundingClientRect().width || 0;
    headerWidth = label.scrollWidth + arrow + (parseFloat(buttonStyle.columnGap) || 0)
      + parseFloat(buttonStyle.paddingLeft) + parseFloat(buttonStyle.paddingRight)
      + parseFloat(headerStyle.paddingLeft) + parseFloat(headerStyle.paddingRight) + 1;
  }
  const width = fittedColumnWidth(state.tracks.map(track => displayValue(track, field)), measureCellText,
    { minimum: columnWidthMinimums[column], headerWidth });
  resizeColumn(column, width, { persist: true });
}
function setupResizableColumns() {
  columnResizers.clear();
  applyColumnWidths();
  const headers = [
    { header: document.querySelector("#track-grid th.row-number"), column: "row" },
    ...editable
      .map(field => tagFieldDefinitions[field]?.column)
      .filter(column => adjustableColumnNames.includes(column))
      .map(column => ({ header: document.querySelector(`#track-grid th[data-column="${column}"]`), column })),
  ];
  headers.forEach(({ header, column }) => {
    if (!header) return;
    const field = editable.find(key => tagFieldDefinitions[key]?.column === column);
    const label = column === "row" ? "Row number" : tagFieldDefinitions[field]?.label || column;
    const handle = document.createElement("span");
    handle.className = "column-resizer";
    handle.dataset.column = column;
    handle.tabIndex = 0;
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", `Resize ${label} column`);
    handle.setAttribute("aria-valuemin", String(columnWidthMinimums[column]));
    handle.setAttribute("aria-valuenow", String(adjustableColumnWidths[column]));
    handle.title = "Drag to resize. Double-click to fit the content.";
    header.append(handle);
    columnResizers.set(column, handle);
    handle.addEventListener("dblclick", event => {
      event.preventDefault(); event.stopPropagation();
      fitColumn(column);
    });
    handle.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault(); event.stopPropagation();
        fitColumn(column);
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault(); event.stopPropagation();
      const direction = event.key === "ArrowLeft" ? -1 : 1;
      resizeColumn(column, adjustableColumnWidths[column] + direction * (event.shiftKey ? 1 : 10), { persist: true });
    });
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      cancelColumnResize?.();
      event.preventDefault(); event.stopPropagation();
      try { handle.setPointerCapture(event.pointerId); } catch { /* Pointer capture is unavailable for some synthetic events. */ }
      handle.classList.add("dragging");
      const startX = event.clientX, startWidth = adjustableColumnWidths[column];
      const resize = move => {
        if (move.pointerId !== event.pointerId) return;
        resizeColumn(column, startWidth + move.clientX - startX);
      };
      const finish = end => {
        if (end?.pointerId !== undefined && end.pointerId !== event.pointerId) return;
        handle.classList.remove("dragging");
        try { handle.releasePointerCapture(event.pointerId); } catch { /* Capture may already be released. */ }
        cancelColumnResize = null;
        persistColumnWidths();
        window.removeEventListener("pointermove", resize); window.removeEventListener("pointerup", finish); window.removeEventListener("pointercancel", finish); window.removeEventListener("blur", finish);
      };
      cancelColumnResize = finish;
      window.addEventListener("pointermove", resize); window.addEventListener("pointerup", finish); window.addEventListener("pointercancel", finish); window.addEventListener("blur", finish, { once: true });
    });
  });
}

const pinGlyphPaths = [
  "M12 17v5",
  "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
];
function rebuildGridColumns() {
  const colgroup = table.querySelector("colgroup");
  const headerRow = table.tHead.rows[0];
  const rowColumn = document.createElement("col");
  rowColumn.dataset.column = "row";
  colgroup.replaceChildren(rowColumn, ...editable.map(field => {
    const column = document.createElement("col");
    column.dataset.column = tagFieldDefinitions[field].column;
    return column;
  }));
  const rowHeader = document.createElement("th");
  rowHeader.className = "row-number";
  rowHeader.textContent = "#";
  headerRow.replaceChildren(rowHeader, ...editable.map(field => {
    const definition = tagFieldDefinitions[field];
    const header = document.createElement("th");
    header.dataset.column = definition.column;
    const button = document.createElement("button");
    button.className = "column-sort";
    button.type = "button";
    const label = document.createElement("span");
    label.className = "column-sort-label";
    label.textContent = definition.label;
    const indicator = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    indicator.classList.add("sort-indicator");
    indicator.setAttribute("viewBox", "0 0 12 12");
    indicator.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "m2 8 4-4 4 4");
    indicator.append(path);
    if (pinnableColumns.includes(field)) {
      const pin = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      pin.classList.add("pin-indicator");
      pin.setAttribute("viewBox", "0 0 24 24");
      pin.setAttribute("aria-hidden", "true");
      for (const d of pinGlyphPaths) {
        const pinPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
        pinPath.setAttribute("d", d);
        pin.append(pinPath);
      }
      const pinnedLabel = document.createElement("span");
      pinnedLabel.className = "pin-label";
      pinnedLabel.textContent = ", pinned";
      button.append(label, pinnedLabel, indicator, pin);
    } else button.append(label, indicator);
    // WebKit does not focus a clicked button and treats the focus() below as
    // focus-visible, so the header records when a mouse click gave it focus.
    // Enter and Space send a click without a mousedown.
    let pressedByMouse = false;
    button.addEventListener("mousedown", () => { pressedByMouse = true; });
    button.addEventListener("click", event => {
      if (pressedByMouse) header.dataset.pointerFocus = "";
      pressedByMouse = false;
      sortTracks(definition.column);
      event.currentTarget.focus();
    });
    header.addEventListener("focusout", () => { delete header.dataset.pointerFocus; });
    header.append(button);
    if (state.sort.column === definition.column && state.sort.direction !== 0) {
      header.setAttribute("aria-sort", state.sort.direction === 1 ? "ascending" : "descending");
    }
    return header;
  }));
  columnElements = new Map([...colgroup.querySelectorAll("col[data-column]")].map(column => [column.dataset.column, column]));
  setupResizableColumns();
}
rebuildGridColumns();

const trackCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const trackFieldByColumn = new Map(
  Object.entries(tagFieldDefinitions).map(([field, definition]) => [definition.column, field]),
);
function compareTracks(left, right) {
  const { column, direction } = state.sort;
  if (!column || direction === 0) return left.originalIndex - right.originalIndex;
  const field = trackFieldByColumn.get(column) || column;
  const leftValue = field === "coverPath" ? (left.hasArtwork ? "artwork" : "") : (left[field] || "");
  const rightValue = field === "coverPath" ? (right.hasArtwork ? "artwork" : "") : (right[field] || "");
  const compared = trackCollator.compare(leftValue, rightValue);
  // Keep imports and equal values predictably ordered in both directions.
  return compared ? compared * direction : left.originalIndex - right.originalIndex;
}
function applyCurrentSort() {
  const anchorId = state.tracks[selectionAnchor?.row]?.id;
  const activeId = state.tracks[activeCell?.row]?.id;
  state.tracks.sort(compareTracks);
  rebuildTrackIndexes();
  if (selectionAnchor) selectionAnchor = targetForTrackId(anchorId, selectionAnchor.key);
  if (activeCell) activeCell = targetForTrackId(activeId, activeCell.key);
  selectionRect = null;
  lastCellPointerDown = null;
  invalidateSelectionBounds();
  find.refreshResults({ preserveViewport: true, reveal: false });
}
function sortTracks(column) {
  state.sort = nextSortState(state.sort, column);
  applyCurrentSort();
  clearSelection();
  document.querySelectorAll("#track-grid th[data-column]").forEach(header => {
    const active = header.dataset.column === state.sort.column;
    if (active && state.sort.direction !== 0) {
      header.setAttribute("aria-sort", state.sort.direction === 1 ? "ascending" : "descending");
    } else {
      header.removeAttribute("aria-sort");
    }
  });
  render();
}
// Selection must survive reordering.  Rows are only a view concern; a track's
// id is assigned once when it enters the list.
function targetForTrackId(id, key) { return trackTarget(state.tracks, id, key, state.rowsByTrackId); }
function selectedCells() { return [...state.selected.cellEntries()]; }
function selectedTargets() {
  return selectedCells().map(({ trackId, key }) => targetForTrackId(trackId, key)).filter(Boolean);
}
function editingTarget() { return state.editing ? targetForTrackId(state.editing.trackId, state.editing.key) : null; }
function record(action) {
  state.undo.push(action);
  const discardedRedo = state.redo;
  state.redo = [];
  const expired = trimHistory(state.undo, state.redo);
  const cleanupCandidates = new Set(expired.flatMap(action => [...coverPathsInAction(action)]));
  for (const discarded of discardedRedo) {
    for (const path of coverPathsInAction(discarded)) cleanupCandidates.add(path);
  }
  queueTempCoverCleanup(cleanupCandidates);
}
function enforceHistoryBudget() {
  const expired = trimHistory(state.undo, state.redo);
  queueTempCoverCleanup(new Set(expired.flatMap(action => [...coverPathsInAction(action)])));
}
function clearHistory() {
  const cleanupCandidates = new Set();
  for (const action of [...state.undo, ...state.redo]) {
    for (const path of coverPathsInAction(action)) cleanupCandidates.add(path);
  }
  state.undo = [];
  state.redo = [];
  queueTempCoverCleanup(cleanupCandidates);
  updateHistoryControls();
}
function applyAction(action, forward) {
  const restored = action.type === "remove" && !forward ? restorableRemovalEntries(state.tracks, action.removed) : [];
  const removed = action.type === "remove" && forward
    ? (action.restoredIds ? action.removed.filter(item => action.restoredIds.has(item.track.id)) : action.removed) : [];
  const updates = action.type === "patch" ? action.changes.flatMap(change => {
    const track = state.tracksById.get(change.id);
    return track ? [{ ...track, ...(forward ? change.after : change.before) }] : [];
  }) : restored.map(item => item.track);
  const budgetError = sessionTextBudget.admit(updates, removed.map(item => item.track.id));
  if (budgetError) { statusError("Could not apply changes.", budgetError); return false; }
  let touchesFilenames = action.type === "remove";
  if (action.type === "patch") {
    action.changes.forEach(change => {
      const track = state.tracksById.get(change.id);
      if (track) {
        applyTrackChange(track, change, forward);
        invalidateCells(change.id, Object.keys(forward ? change.after : change.before));
      }
      const changedKeys = Object.keys(forward ? change.after : change.before);
      if (changedKeys.includes("filename")) touchesFilenames = true;
      if (changedKeys.some(key => tagFieldDefinitions[key]?.searchable)) find.invalidateSearchText(change.id);
    });
  }
  if (action.type === "remove") {
    if (forward) {
      state.tracks = removeTracksForAction(state.tracks, action.restoredIds ? action.removed.filter(item => action.restoredIds.has(item.track.id)) : action.removed);
      action.removed.forEach(({ track }) => find.invalidateSearchText(track.id));
    } else {
      action.skippedRestorations = action.removed.length - restored.length;
      action.restoredIds = new Set(restored.map(item => item.track.id));
      state.tracks = restoreTracksForAction(state.tracks, restored);
    }
    invalidateHistoryAction(action);
    rebuildTrackIndexes();
  }
  if (touchesFilenames) filenameContentWidthCache.invalidate();
  const touchesSearchableFields = action.type === "remove"
    || action.changes.some(change => Object.keys(forward ? change.after : change.before).some(key => tagFieldDefinitions[key]?.searchable));
  if (touchesSearchableFields) find.refreshResults({ preserveViewport: true, reveal: false });
  dirtyCounter.bump();
  selectionControlsCacheValid = false;
  return true;
}
function stopEditing() {
  if (state.editing) invalidateCells(state.editing.trackId, [state.editing.key]);
  state.editing = null;
}
// Returns null for invalid input, false for an unchanged edit, and otherwise
// the number of cells that changed.
// With { undoable: false } the change is applied without a history entry and
// both stacks are cleared, as for an over-budget Replace all.
function updateTracks(updates, { undoable = true } = {}) {
  // History stores only user-editable values. Derived save state must be
  // recalculated against the latest savedValues when an action is replayed.
  const normalizedUpdates = [];
  for (const { track, values } of mergeTrackUpdates(updates.filter(Boolean))) {
    const normalized = normalizeTrackValues(track, values);
    if (normalized.error) { status(normalized.error); return null; }
    normalizedUpdates.push({ track, values: normalized.values });
  }
  const changes = normalizedUpdates.map(({ track, values }) => createTrackChange(track, values)).filter(Boolean);
  if (!changes.length) return false;
  const action = { type: "patch", changes };
  if (!applyAction(action, true)) return null;
  if (undoable) record(action);
  else {
    clearHistory();
    queueTempCoverCleanup(coverPathsInAction(action));
  }
  return changes.reduce((count, change) => count + changedCellCount(change), 0);
}
const COVER_PROGRESS_INTERVAL_MS = 100;
function coverPreparationProgress() {
  let lastReport = 0;
  return (finished, total) => {
    const now = Date.now();
    if (finished > 0 && finished < total && now - lastReport < COVER_PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    status(`Preparing original cover art (${finished} of ${total})…`);
  };
}
function confirmCoverChangeWithoutUndo(kind, count) {
  const tracks = `${count.toLocaleString()} track${count === 1 ? "" : "s"}`;
  const clearing = kind === "clear";
  $("#cover-undo-title").textContent = `${clearing ? "Clear" : "Replace"} artwork on ${tracks} without undo?`;
  $("#cover-undo-warning").textContent =
    "This change cannot be undone, and Vauta clears the undo and redo history. "
    + "Any other selected cells in this action cannot be undone either. Files change only when you save.";
  $("#confirm-cover-without-undo").textContent = `${clearing ? "Clear" : "Replace"} without undo`;
  return new Promise(resolve => {
    pendingCoverConfirmation = resolve;
    showModal(coverUndoModal);
  });
}
function settleCoverConfirmation(confirmed) {
  const resolve = pendingCoverConfirmation;
  pendingCoverConfirmation = null;
  hideModal(coverUndoModal);
  resolve?.(confirmed);
}
// Resolves to null when the user cancels. Above the undo limit, the whole
// action runs without undo and no original cover is extracted.
async function prepareCoverChange(coverTracks, kind, { reportProgress = true } = {}) {
  const plan = planOriginalCoverPreservation(coverTracks);
  if (plan.requiresConfirmation) {
    if (pendingCoverConfirmation) {
      status("Answer the open artwork prompt first.");
      return null;
    }
    if (!await confirmCoverChangeWithoutUndo(kind, plan.affected)) {
      status("Nothing was changed.");
      return null;
    }
    return { undoable: false, reportedProgress: false };
  }
  await preserveOriginalCovers(coverTracks, { onProgress: reportProgress ? coverPreparationProgress() : null });
  return { undoable: true, reportedProgress: plan.originals.length > 0 };
}
async function revertSelection() {
  if (!state.selected.size || state.editing || savingChanges || saveWaiting || revertingSelection) return;
  const selected = state.selected.clone();
  const snapshotTracksById = new Map();
  for (const { trackId } of selected.cellEntries()) {
    const track = state.tracksById.get(trackId);
    if (track) snapshotTracksById.set(track.id, track);
  }
  const count = revertableSelectionCount(selected, snapshotTracksById);
  if (!count) return status("The selected cells already match their last saved values.");

  const savedCoverTracks = [...snapshotTracksById.values()].filter(track =>
    selected.hasCell(track.id, "coverPath")
      && currentCoverKey(track) !== (track.savedValues?.coverPath || "")
      && Boolean(track.savedValues?.coverPath),
  );
  let activePaths = [];
  revertingSelection = true;
  updateSelectionControls();
  try {
    let savedCoverPaths = new Map();
    if (savedCoverTracks.length) {
      status("Restoring saved cover art…");
      ({ paths: savedCoverPaths, activePaths } = await loadSavedCoverPaths(savedCoverTracks));
    }
    const liveTracksById = new Map([...snapshotTracksById].filter(([id, track]) => state.tracksById.get(id) === track));
    const updates = revertTrackUpdates(selected, liveTracksById, savedCoverPaths);
    const reverted = updates.reduce(
      (total, { values }) => total + editable.filter(key => Object.hasOwn(values, key)).length,
      0,
    );
    if (!reverted) return status("The selected cells already match their last saved values.");
    const result = updateTracks(updates);
    if (result === null) return;
    if (result === false) return status("The selected cells already match their last saved values.");
    render();
    applyColumnWidths();
    status(reverted === 1
      ? "Restored 1 cell to its last saved value."
      : `Restored ${reverted} cells to their last saved values.`);
  } catch (error) {
    statusError("Could not revert selected values.", error);
  } finally {
    activePaths.forEach(path => releaseActiveTempCoverPath(path));
    revertingSelection = false;
    updateControls();
    continueQueuedClose();
  }
}
function clearSelection() { state.selected.clear(); invalidateSelectionBounds(); clearSelectionClasses(); selectionAnchor = null; selectionRect = null; activeCell = null; updateSelectionControls(); }
function clearUserSelection() {
  cancelSelectionDrag();
  clearSelection();
}
function cancelSelectionDrag() {
  selectionDrag = false; selectionAdditiveDrag = false; selectionDragMoved = false;
  selectionPointer = null; selectionPointerId = null; selectionDragOrigin = null;
  selectionDragStartScrollTop = null;
  if (selectionPaintFrame !== null) cancelUiCallback(selectionPaintFrame);
  selectionPaintFrame = null;
  if (selectionControlsFrame !== null) cancelUiCallback(selectionControlsFrame);
  selectionControlsFrame = null;
}
function undo() {
  const action = state.undo.at(-1);
  if (!action) return status("Nothing to undo.");
  if (historyActionTouchesDeletingCover(action)) return status("Artwork cleanup is in progress. Try Undo again when it finishes.");
  if (!applyAction(action, false)) return;
  state.undo.pop(); state.redo.push(action); enforceHistoryBudget(); clearSelection(); stopEditing(); render(); status(action.skippedRestorations ? `Undid removal. Skipped restoring ${action.skippedRestorations} track${action.skippedRestorations === 1 ? "" : "s"} already open.` : "Undid last change.");
}
function redo() {
  const action = state.redo.at(-1);
  if (!action) return status("Nothing to redo.");
  if (historyActionTouchesDeletingCover(action)) return status("Artwork cleanup is in progress. Try Redo again when it finishes.");
  if (!applyAction(action, true)) return;
  state.redo.pop(); state.undo.push(action); enforceHistoryBudget(); clearSelection(); stopEditing(); render(); status("Redid last change.");
}
function selectedRows() { return [...new Set(selectedTargets().map(target => target.row))]; }
function updateHistoryControls() {
  const blocked = savingChanges || revertingSelection || filenameRenameInProgress || state.editing !== null;
  undoAction.disabled = blocked || state.undo.length === 0;
  redoAction.disabled = blocked || state.redo.length === 0;
}
function updateControls() {
  artworkDropPreview.refresh();
  const hasTracks = state.tracks.length > 0;
  saveButton.disabled = !hasTracks || saveWaiting || savingChanges || revertingSelection || filenameRenameInProgress;
  saveErrorModal.querySelectorAll("button").forEach(button => {
    button.disabled = saveWaiting || savingChanges || revertingSelection || filenameRenameInProgress || startupRecoveryBlocked;
  });
  cleanList.disabled = !hasTracks || savingChanges || revertingSelection || filenameRenameInProgress;
  openDirectory.disabled = filenameRenameInProgress || savingChanges || revertingSelection;
  openMusicEmpty.disabled = filenameRenameInProgress;
  pickFilesEmpty.disabled = filenameRenameInProgress;
  pickFoldersEmpty.disabled = filenameRenameInProgress;
  updateHistoryControls();
  updateSelectionControls();
  find.updateControls();
  const changedTracks = dirtyCounter.countOf(state.tracks);
  void syncDocumentEdited(changedTracks > 0);
  // A quick save shows no dialog, so the button itself says that one is running.
  const saveText = savingChanges ? "Saving…" : "Save all";
  saveLabel.textContent = saveText;
  saveButton.setAttribute("aria-label", saveText);
  saveButton.classList.toggle("has-unsaved-changes", changedTracks > 0);
  dirtyCount.textContent = `${changedTracks.toLocaleString()} unsaved track${changedTracks === 1 ? "" : "s"}`;
  dirtyCount.classList.toggle("hidden", changedTracks === 0);
  trackCount.textContent = `${state.tracks.length.toLocaleString()} track${state.tracks.length === 1 ? "" : "s"}`;
}
function createSpacerRow() {
  const row = document.createElement("tr");
  row.className = "virtual-spacer";
  row.setAttribute("aria-hidden", "true");
  const cell = document.createElement("td");
  cell.colSpan = editable.length + 1;
  row.append(cell);
  return row;
}
const topSpacer = createSpacerRow();
const bottomSpacer = createSpacerRow();
function setSpacerHeight(spacer, height) {
  spacer.hidden = height === 0;
  const pixels = `${Math.max(0, height)}px`;
  spacer.style.height = pixels;
  spacer.firstElementChild.style.height = pixels;
}
function createTrackRow() {
  const row = document.createElement("tr");
  row.setAttribute("role", "row");
  const rowHeader = document.createElement("td");
  rowHeader.setAttribute("role", "rowheader");
  row.append(rowHeader);
  editable.forEach(() => {
    const cell = document.createElement("td");
    cell.setAttribute("role", "gridcell");
    row.append(cell);
  });
  return row;
}
function updateTrackCell(cell, track, row, key) {
  cell.className = "cell";
  cell.dataset.row = row;
  cell.dataset.key = key;
  cell.tabIndex = -1;
  setCellSelected(cell, state.selected.size > 0 && state.selected.hasCell(track.id, key));
  if (track.dirtyFields?.[key]) cell.classList.add("dirty");
  const findMatching = find.state.open && fieldMaskIncludes(find.state.matchMasks, track.id, key, searchable);
  if (find.state.open) {
    const findId = `${track.id}:${key}`;
    if (findMatching) cell.classList.add("find-match");
    if (find.currentMatchId() === findId) {
      cell.classList.add("find-current");
      cell.setAttribute("aria-current", "true");
    } else cell.removeAttribute("aria-current");
  }
  const embeddedCover = currentCoverKey(track) === embeddedArtworkKey;
  const displayCoverPath = embeddedCover ? (track.coverPreviewPath || track.coverPath) : track.coverPath;
  const value = key === "coverPath" ? `${currentCoverKey(track)}|${displayCoverPath || ""}|${track.coverPreviewState || "none"}` : cellText(track, key);
  const hasEditor = cell.firstElementChild?.matches(".cell-editor") === true;
  const isActiveEditor = state.editing?.trackId === track.id && state.editing.key === key;
  if (!shouldReplaceCellContent(cell.dataset.value, value, hasEditor, isActiveEditor)) {
    if (key !== "coverPath") find.markCellText(cell, findMatching);
    return;
  }
  cell.dataset.value = value;
  cell.classList.remove("multiline-editing");
  if (key === "coverPath") {
    const placeholder = !track.hasArtwork ? { label: "No artwork", state: "none", symbol: "no-artwork" }
      : track.coverPreviewState === "error" && !track.coverPath ? { label: "Artwork unavailable", state: "unavailable", symbol: "warning" }
      : { label: "Loading artwork…", state: "loading", symbol: "loading" };
    const content = displayCoverPath
      ? Object.assign(document.createElement("img"), { className: "cover", alt: "Cover art", src: assetUrl(displayCoverPath), loading: "lazy", decoding: "async" })
      : Object.assign(document.createElement("span"), { className: "cover-placeholder", title: placeholder.label, ariaLabel: placeholder.label });
    if (!displayCoverPath) {
      content.dataset.state = placeholder.state;
      content.append(gridSymbol(placeholder.symbol));
    }
    if (embeddedCover && track.coverPreviewPath && content instanceof HTMLImageElement) {
      content.addEventListener("load", () => { track.coverPreviewAssetFailures = 0; }, { once: true });
      content.addEventListener("error", () => {
        if (state.tracksById.get(track.id) !== track || track.coverPreviewPath !== displayCoverPath) return;
        track.coverPreviewPath = "";
        track.coverPreviewAssetFailures = (track.coverPreviewAssetFailures || 0) + 1;
        track.coverPreviewState = track.coverPreviewAssetFailures >= 2 ? "error" : "idle";
        invalidateCells(track.id, ["coverPath"]);
        scheduleVirtualRender();
      }, { once: true });
    }
    cell.replaceChildren(content);
    if (embeddedCover && !track.coverPreviewPath && track.hasArtwork && track.coverPreviewState !== "error") void ensureTrackCoverPreview(track);
  } else {
    cell.textContent = value;
    find.markCellText(cell, findMatching, true);
  }
}
function updateTrackRow(rowElement, track, row, fields = null) {
  rowElement.dataset.trackId = track.id;
  rowElement.dataset.row = row;
  rowElement.setAttribute("aria-rowindex", String(row + 2));
  // A failed save stays marked until the track saves or its edits are reverted.
  const saveError = !track.tagError && track.dirty ? state.saveErrors.get(track.id) : undefined;
  if (track.tagError) rowElement.classList.add("load-error"); else rowElement.classList.remove("load-error");
  if (saveError) rowElement.classList.add("save-error"); else rowElement.classList.remove("save-error");
  if (track.tagError) rowElement.title = `Unreadable metadata: ${track.tagError}`;
  else if (saveError) rowElement.title = `Not saved: ${saveError}`;
  else rowElement.removeAttribute("title");
  const rowNumber = rowElement.cells[0];
  rowNumber.className = track.dirty ? "row-number row-dirty" : "row-number";
  if (track.tagError || saveError) {
    // The symbol replaces the number, so the label keeps the row's position readable.
    if (!rowNumber.firstElementChild) rowNumber.replaceChildren(gridSymbol("warning"));
    rowNumber.setAttribute("aria-label", `Row ${row + 1}, ${track.tagError ? "unreadable metadata" : "not saved"}`);
  } else {
    rowNumber.removeAttribute("aria-label");
    rowNumber.textContent = String(row + 1);
  }
  const fieldsToUpdate = fields === null ? editable : fields;
  fieldsToUpdate.forEach(key => {
    const column = editable.indexOf(key);
    if (column >= 0) updateTrackCell(rowElement.cells[column + 1], track, row, key);
  });
}
function viewportHeight() {
  return cachedViewportHeight ?? grid.clientHeight;
}
function viewportRowCount() {
  return Math.ceil(Math.max(rowHeight, viewportHeight() - HEADER_HEIGHT) / rowHeight);
}
function currentVisibleRange(overscan = 0) {
  return visibleRowRange(state.tracks.length, grid.scrollTop, viewportHeight(), rowHeight, HEADER_HEIGHT, overscan);
}
function targetVisibleRange() {
  const visibleRows = viewportRowCount();
  const overscan = Math.max(MIN_ROW_OVERSCAN, visibleRows * VIEWPORT_OVERSCAN_MULTIPLIER);
  return { range: currentVisibleRange(overscan), guardRows: visibleRows };
}
function reconcileBodyRows(desiredRows) {
  desiredRows.forEach((row, index) => {
    const current = body.children[index];
    if (current !== row) body.insertBefore(row, current || null);
  });
  while (body.children.length > desiredRows.length) body.lastElementChild.remove();
}
function rebuildVisibleRows(range) {
  const nextRowsByIndex = new Map();
  const nextRowsByTrackId = new Map();
  const desiredRows = [topSpacer];
  setSpacerHeight(topSpacer, range.start * rowHeight);
  for (let row = range.start; row < range.end; row++) {
    const track = state.tracks[row];
    const rowElement = renderedRowsByTrackId.get(track.id) || createTrackRow();
    updateTrackRow(rowElement, track, row);
    nextRowsByIndex.set(row, rowElement);
    nextRowsByTrackId.set(track.id, rowElement);
    desiredRows.push(rowElement);
  }
  setSpacerHeight(bottomSpacer, (state.tracks.length - range.end) * rowHeight);
  desiredRows.push(bottomSpacer);
  reconcileBodyRows(desiredRows);
  renderedRowsByIndex = nextRowsByIndex;
  renderedRowsByTrackId = nextRowsByTrackId;
  renderedRange = range;
  renderedStructureVersion = trackStructureVersion;
}
function patchInvalidatedCells() {
  invalidatedCells.forEach((fields, trackId) => {
    const rowElement = renderedRowsByTrackId.get(trackId);
    const track = state.tracksById.get(trackId);
    const row = state.rowsByTrackId.get(trackId);
    if (rowElement && track && row !== undefined) updateTrackRow(rowElement, track, row, fields);
  });
}
function render() {
  cancelUiCallback(virtualRenderFrame);
  virtualRenderFrame = null;
  updateControls();
  syncOpenCoverPreview();
  const hasTracks = state.tracks.length > 0;
  dropZone.classList.toggle("hidden", hasTracks);
  grid.classList.toggle("hidden", !hasTracks);
  table.setAttribute("aria-rowcount", String(state.tracks.length + 1));
  table.setAttribute("aria-colcount", String(editable.length + 1));
  if (!hasTracks) {
    artworkDropPreview.invalidatePosition();
    cancelStaleCoverPreviewLoads({ start: 0, end: 0 });
    body.replaceChildren();
    renderedRowsByIndex = new Map();
    renderedRowsByTrackId = new Map();
    renderedRange = { start: 0, end: 0 };
    renderedStructureVersion = trackStructureVersion;
    invalidatedCells.clear();
    return;
  }
  const viewportRange = currentVisibleRange();
  const { range: targetRange, guardRows } = targetVisibleRange();
  const refreshRange = renderedStructureVersion !== trackStructureVersion
    || shouldRefreshVisibleRange(renderedRange, viewportRange, state.tracks.length, guardRows);
  const range = refreshRange ? targetRange : renderedRange;
  cancelStaleCoverPreviewLoads(targetRange);
  const editing = editingTarget();
  if (refreshRange && editing && (editing.row < range.start || editing.row >= range.end)) {
    const input = body.querySelector("td.cell .cell-editor");
    if (input) {
      if (!commitEdit(input.value, false)) {
        // Retain invalid text and return the viewport to the row that needs correction.
        revealRow(editing.row);
      }
      return;
    }
    stopEditing();
  }
  if (refreshRange) rebuildVisibleRows(range);
  else patchInvalidatedCells();
  if (find.state.findHighlightsDirty) find.refreshHighlights();
  invalidatedCells.clear();
  artworkDropPreview.refresh();
}
function refreshSelection() {
  selectionRect = null;
  renderedRowsByIndex.forEach((rowElement, row) => {
    editable.forEach((key, column) => {
      setCellSelected(rowElement.cells[column + 1], state.selected.hasCell(state.tracks[row]?.id, key));
    });
  });
  updateSelectionControls();
}
function cellAt(row, column) { return renderedRowsByIndex.get(row)?.cells[column + 1]; }
function revealRow(row) {
  const contentHeight = Math.max(rowHeight, viewportHeight() - HEADER_HEIGHT);
  const rowTop = row * rowHeight;
  const rowBottom = rowTop + rowHeight;
  let nextScrollTop = grid.scrollTop;
  if (rowTop < grid.scrollTop) nextScrollTop = rowTop;
  else if (rowBottom > grid.scrollTop + contentHeight) nextScrollTop = rowBottom - contentHeight;
  if (nextScrollTop === grid.scrollTop) return false;
  grid.scrollTop = nextScrollTop;
  return true;
}
function revealColumn(column) {
  const header = table.tHead.rows[0].cells[column + 1];
  if (!header) return false;
  // A stuck sticky header reports its stuck offsetLeft, so the pinned column's natural position comes from the layout.
  const columnLeft = editable[column] === activePin?.field ? activePin.left : header.offsetLeft;
  const nextScrollLeft = pinnedRevealScrollLeft(columnLeft, header.offsetWidth, grid.scrollLeft, grid.clientWidth, activePin);
  if (nextScrollLeft === grid.scrollLeft) return false;
  grid.scrollLeft = nextScrollLeft;
  return true;
}
function centerRow(row) {
  const contentHeight = Math.max(rowHeight, viewportHeight() - HEADER_HEIGHT);
  const nextScrollTop = centeredRowScrollTop(state.tracks.length, row, contentHeight, rowHeight);
  if (nextScrollTop === grid.scrollTop) return false;
  grid.scrollTop = nextScrollTop;
  return true;
}
// Selected neighbours share a thin seam instead of two full outlines. The joins
// are classes because matching the cell above in CSS needs :has(), which took
// about 200 ms per re-render with a whole library selected. Mounted rows are
// contiguous, so adjacent rows in the body are adjacent tracks.
function refreshSelectionJoins() {
  const rows = [...body.children].map(row => row.dataset.trackId ? row.cells : null);
  const selectedAt = (cells, column) => cells?.[column]?.classList.contains("selected") === true;
  rows.forEach((cells, index) => {
    if (!cells) return;
    for (let column = 0; column < cells.length; column++) {
      const cell = cells[column];
      const selected = column > 0 && selectedAt(cells, column);
      const next = cells[column + 1];
      if (column === 0) cell.classList.toggle("row-selected", [...cells].some((each, at) => at > 0 && each.classList.contains("selected")));
      cell.classList.toggle("before-selected", selectedAt(cells, column + 1) && !next.classList.contains("artwork-drop-target"));
      cell.classList.toggle("joins-left", selected && selectedAt(cells, column - 1));
      cell.classList.toggle("joins-right", selected && selectedAt(cells, column + 1));
      cell.classList.toggle("joins-above", selected && selectedAt(rows[index - 1], column));
      cell.classList.toggle("joins-below", selected && selectedAt(rows[index + 1], column));
    }
  });
}
// While one cell of a multi-cell selection is edited, the other selected text
// cells show the typed text, because committing writes it to all of them. The
// preview is an attribute that CSS draws over the cell, so cell contents, the
// value cache, and history are untouched.
let editPreview = null;
let editPreviewShown = false;
function refreshEditPreview() {
  if (!state.editing) editPreview = null;
  if (editPreview === null && !editPreviewShown) return;
  editPreviewShown = editPreview !== null;
  for (const cell of body.querySelectorAll(editPreviewShown ? "td.cell" : "td.cell[data-preview]")) {
    const previewed = editPreviewShown && cell.classList.contains("selected") && cell.dataset.key !== "coverPath" && cell.firstElementChild?.tagName !== "INPUT";
    if (previewed) cell.dataset.preview = editPreview;
    else delete cell.dataset.preview;
  }
}
function forEachRenderedCell(visit) {
  renderedRowsByTrackId.forEach((rowElement, trackId) => {
    editable.forEach((key, column) => {
      const cell = rowElement.cells[column + 1];
      if (cell) visit(cell, trackId, key);
    });
  });
}
const find = installFindReplace({
  document, window, state,
  elements: {
    findAction: $("#find-action"), findMenuAction: $("#find-menu-action"), findMenu, findBar: $("#find-bar"),
    findQuery: $("#find-query"), findResults: $("#find-results"), findPrevious: $("#find-previous"),
    findNext: $("#find-next"), findField: $("#find-field"), findMatchCase: $("#find-match-case"),
    findEmpty: $("#find-empty"), replaceQuery: $("#replace-query"), replaceLabel: $("#replace-label"),
    replaceCurrent: $("#replace-current"), replaceAll: $("#replace-all"),
    replaceRow: $("#replace-row"), toggleReplace: $("#toggle-replace"), closeButton: $("#close-find"),
    replaceUndoModal: $("#replace-undo-modal"), replaceUndoWarning: $("#replace-undo-warning"),
    cancelReplaceWithoutUndo: $("#cancel-replace-without-undo"),
    confirmReplaceWithoutUndo: $("#confirm-replace-without-undo"), grid,
  },
  isBusy: () => savingChanges || revertingSelection,
  searchableFields: () => searchable,
  forEachRenderedCell, targetForTrackId, centerRow,
  revealField: key => revealColumn(editable.indexOf(key)),
  render, applyAction, record, clearHistory, updateControls, status, statusError, showModal, hideModal,
  closeToolsMenu: () => closeToolsMenu(),
});
const { close: closeToolsMenu } = installToolsMenu({
  document, window, trigger: toolsMenuAction, menu: toolsMenu, closeFindMenu: find.closeMenu, invoke, statusError,
});
function applyTagLayout(nextLayout, { persist = false, force = false } = {}) {
  const next = sanitizeTagLayout(nextLayout);
  if (state.editing && !finishActiveEdit()) {
    tagLayoutControl.value = tagLayout;
    return;
  }
  if (!force && next === tagLayout) {
    if (persist) saveTagLayout(settingsStorage, tagLayout);
    return;
  }
  const selectedCellsBefore = [...state.selected.cellEntries()];
  tagLayout = next;
  editable = [...fieldsForTagLayout(tagLayout, customLayout)];
  searchable = [...searchableFieldsForTagLayout(tagLayout, customLayout)];
  const nextSelection = createCellSelection(editable);
  selectedCellsBefore.forEach(({ trackId, key }) => {
    if (editable.includes(key)) nextSelection.addCell(trackId, key);
  });
  state.selected = nextSelection;
  selectionRect = null;
  if (selectionAnchor && !editable.includes(selectionAnchor.key)) selectionAnchor = null;
  if (activeCell && !editable.includes(activeCell.key)) activeCell = null;
  if (state.editing && !editable.includes(state.editing.key)) stopEditing();

  const visibleColumns = new Set(editable.map(field => tagFieldDefinitions[field].column));
  if (state.sort.column && !visibleColumns.has(state.sort.column)) {
    state.sort = { column: null, direction: 0 };
    applyCurrentSort();
  }
  find.dropUnsearchableField();
  tagLayoutControl.value = tagLayout;
  customLayoutRow.classList.toggle("hidden", tagLayout !== "custom");
  find.rebuildFieldOptions();
  rebuildGridColumns();
  topSpacer.firstElementChild.colSpan = editable.length + 1;
  bottomSpacer.firstElementChild.colSpan = editable.length + 1;
  body.replaceChildren();
  renderedRowsByIndex = new Map();
  renderedRowsByTrackId = new Map();
  renderedRange = { start: 0, end: 0 };
  renderedStructureVersion = -1;
  invalidatedCells.clear();
  invalidateSelectionBounds();
  find.refreshResults({ preserveViewport: true, reveal: false });
  if (persist) saveTagLayout(settingsStorage, tagLayout);
  render();
}
find.rebuildFieldOptions();
const customLayoutDialog = installCustomLayoutDialog({
  document,
  modal: $("#custom-layout-modal"),
  groups: $("#custom-layout-groups"),
  openButton: $("#edit-custom-layout"),
  doneButton: $("#custom-layout-done"),
  currentFields: () => editable,
  applyFields(fields) {
    customLayout = fields;
    saveCustomLayoutFields(settingsStorage, fields);
    applyTagLayout("custom", { persist: true, force: true });
  },
  showModal, hideModal,
});
customLayoutRow.classList.toggle("hidden", tagLayout !== "custom");
const { close: closeSettingsPanel, toggle: toggleSettingsPanel } = installSettingsPanel({
  document, window, getStorage: settingsStorage,
  action: settingsAction, panel: settingsPanel, themeGroup: darkMode,
  tagLayoutControl, tagLayout, applyTagLayout, closeFindMenu: find.closeMenu, closeToolsMenu,
  rowSizeGroup: $("#row-size"), rowSize, applyRowSize,
});
$("#confirm-cover-without-undo").onclick = () => settleCoverConfirmation(true);
$("#cancel-cover-without-undo").onclick = () => settleCoverConfirmation(false);
coverUndoModal.addEventListener("pointerdown", event => {
  if (event.target === coverUndoModal) settleCoverConfirmation(false);
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || coverUndoModal.classList.contains("hidden")) return;
  event.preventDefault();
  settleCoverConfirmation(false);
});
const UI_WATCHDOG_MS = 100;
function scheduleUiCallback(callback) {
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    if (scheduled.frame !== null) cancelAnimationFrame(scheduled.frame);
    clearTimeout(scheduled.timeout);
    callback();
  };
  const scheduled = {
    frame: document.hidden ? null : requestAnimationFrame(fire),
    timeout: setTimeout(fire, document.hidden ? 0 : UI_WATCHDOG_MS),
  };
  return scheduled;
}
function cancelUiCallback(scheduled) {
  if (!scheduled) return;
  if (scheduled.frame !== null) cancelAnimationFrame(scheduled.frame);
  clearTimeout(scheduled.timeout);
}
// A new row size keeps the top visible row at the top and rebuilds the
// mounted rows, whose spacers were measured in the old height.
function applyRowSize(size) {
  if (size === rowSize || !Object.hasOwn(rowSizes, size)) return;
  const topRow = grid.scrollTop / rowHeight;
  rowSize = size;
  rowHeight = rowSizes[size].rowHeight;
  document.documentElement.dataset.rowSize = size;
  renderedStructureVersion = -1;
  // The first render sizes the spacers for the new height, so the scroll
  // position below is not clamped; the second mounts the rows around it.
  render();
  grid.scrollTop = Math.round(topRow * rowHeight);
  render();
  artworkDropPreview.invalidatePosition();
}
function scheduleVirtualRender() {
  if (virtualRenderFrame !== null) return;
  virtualRenderFrame = scheduleUiCallback(() => {
    virtualRenderFrame = null;
    render();
  });
}
function handleVirtualScroll() {
  const viewportRange = currentVisibleRange();
  cancelStaleCoverPreviewLoads(targetVisibleRange().range);
  const viewportIsMounted = renderedStructureVersion === trackStructureVersion
    && viewportRange.start >= renderedRange.start
    && viewportRange.end <= renderedRange.end;
  if (viewportIsMounted) {
    const guardRows = viewportRowCount();
    if (shouldRefreshVisibleRange(renderedRange, viewportRange, state.tracks.length, guardRows)) scheduleVirtualRender();
    return;
  }
  if (virtualRenderFrame !== null) cancelUiCallback(virtualRenderFrame);
  virtualRenderFrame = null;
  render();
}
// The header casts a soft shadow only while rows sit beneath it. The class
// changes only when the list leaves or returns to its top.
let gridScrolledDown = false;
function updateHeaderShadow() {
  const scrolledDown = grid.scrollTop > 0;
  if (scrolledDown === gridScrolledDown) return;
  gridScrolledDown = scrolledDown;
  grid.classList.toggle("scrolled-down", scrolledDown);
}
grid.addEventListener("scroll", () => { updatePinDivider(); updateHeaderShadow(); handleVirtualScroll(); }, { passive: true });
new ResizeObserver(() => {
  cachedViewportHeight = grid.clientHeight;
  applyColumnWidths();
  scheduleVirtualRender();
}).observe(grid);
function setRangeCell(row, column, selected) {
  const track = state.tracks[row];
  if (!track) return;
  const key = editable[column];
  if (selected) state.selected.addCell(track.id, key); else state.selected.deleteCell(track.id, key);
  setCellSelected(cellAt(row, column), selected);
}
function paintSelectionRectangles(rectangles, selected) {
  if (!rectangles.length) return;
  invalidateSelectionBounds();
  rectangles.forEach(rectangle => {
    for (let row = rectangle.firstRow; row <= rectangle.lastRow; row++) {
      for (let column = rectangle.firstColumn; column <= rectangle.lastColumn; column++) setRangeCell(row, column, selected);
    }
  });
}
function clearSelectionClasses() {
  body.querySelectorAll("td.cell").forEach(cell => setCellSelected(cell, false));
}
function setCellSelected(cell, selected) {
  if (!cell) return;
  cell.classList.toggle("selected", selected);
  cell.setAttribute("aria-selected", String(selected));
}
function scheduleSelectionControlsRefresh() {
  if (selectionControlsFrame !== null) return;
  selectionControlsFrame = scheduleUiCallback(() => {
    selectionControlsFrame = null;
    updateSelectionControls();
  });
}
function selectRange(anchor, target, additive = false, reset = false, deferControls = false) {
  const next = {
    firstRow: Math.min(anchor.row, target.row), lastRow: Math.max(anchor.row, target.row),
    firstColumn: Math.min(editable.indexOf(anchor.key), editable.indexOf(target.key)), lastColumn: Math.max(editable.indexOf(anchor.key), editable.indexOf(target.key)),
  };
  const previous = reset ? null : selectionRect;
  if (!reset && previous?.firstRow === next.firstRow && previous.lastRow === next.lastRow && previous.firstColumn === next.firstColumn && previous.lastColumn === next.lastColumn) return;
  if ((reset || !previous) && !additive) {
    state.selected.clear();
    invalidateSelectionBounds();
    clearSelectionClasses();
  }
  const delta = selectionRectangleDelta(previous, next);
  if (!additive) paintSelectionRectangles(delta.removed, false);
  paintSelectionRectangles(delta.added, true);
  selectionRect = next;
  if (deferControls) scheduleSelectionControlsRefresh();
  else updateSelectionControls();
}
function selectCell(row, key, additive = false, { revealHorizontally = false, focusGrid = true } = {}) {
  selectionRect = null;
  if (!additive) { state.selected.clear(); clearSelectionClasses(); }
  state.selected.addCell(state.tracks[row].id, key);
  invalidateSelectionBounds();
  selectionAnchor = { row, key };
  activeCell = { row, key };
  if (revealRow(row)) render();
  if (revealHorizontally) revealColumn(editable.indexOf(key));
  setCellSelected(cellAt(row, editable.indexOf(key)), true);
  updateSelectionControls();
  if (focusGrid) $("#grid-wrap").focus();
}
const pendingEditOperations = new Set();
let saveWaiting = false;
function runPendingEdit(operation) {
  if (startupRecoveryBlocked || savingChanges || saveWaiting || pendingEditOperations.size >= 32) {
    status("Wait for the current operation or recovery to finish, then try again.");
    return Promise.resolve();
  }
  const pending = new Promise(resolve => resolve(operation()));
  pendingEditOperations.add(pending);
  return pending.finally(() => {
    pendingEditOperations.delete(pending);
    continueQueuedClose();
  });
}
function clearCells(cells) { return runPendingEdit(() => clearCellsImpl(cells)); }
async function clearCellsImpl(cells) {
  const targets = cells
    .filter(({ key }) => key !== "filename")
    .filter(({ trackId, key }) => targetForTrackId(trackId, key))
    .map(({ trackId, key }) => ({ trackId, key }));
  if (!targets.length) {
    const live = cells.filter(({ trackId, key }) => targetForTrackId(trackId, key));
    return status(live.length ? "Filename cells cannot be cleared." : "No selected cells remain available.");
  }
  try {
    const coverTracks = targets.filter(({ key }) => key === "coverPath").map(({ trackId }) => state.tracksById.get(trackId)).filter(Boolean);
    const change = await prepareCoverChange(coverTracks, "clear");
    if (!change) return;
    if (updateTracks(targets.map(({ trackId, key }) => {
      const track = state.tracksById.get(trackId);
      return track ? { track, values: key === "coverPath" ? { coverPath: "", coverChanged: true, dirty: true } : { [key]: "", dirty: true } } : null;
    }).filter(Boolean), { undoable: change.undoable })) {
      render();
      if (change.reportedProgress || !change.undoable) status("Cleared selected values.");
    }
  } catch (error) { statusError("Could not clear selected values.", error); }
}
function toggleCell(row, key) {
  selectionRect = null;
  const track = state.tracks[row];
  if (!track) return;
  const selected = !state.selected.hasCell(track.id, key);
  if (selected) state.selected.addCell(track.id, key); else state.selected.deleteCell(track.id, key);
  setCellSelected(cellAt(row, editable.indexOf(key)), selected);
  invalidateSelectionBounds();
  selectionAnchor = { row, key };
  activeCell = { row, key };
  updateSelectionControls();
  $("#grid-wrap").focus();
}
function commitEdit(value, focusGrid = true) {
  if (!state.editing) return true;
  if (savingChanges) return false;
  const editing = editingTarget();
  if (!editing) { stopEditing(); render(); return true; }
  const { row, key } = editing;
  if (tagFieldDefinitions[key]?.multiline) value = editedText(displayValue(state.tracks[row], key), value);
  const targets = selectedCells().filter(cell => cell.key !== "coverPath");
  const fallback = { trackId: state.tracks[row].id, key };
  // Shift+Enter in a Comment or Lyrics editor types into every selected cell,
  // and a one-line field cannot open a value with line breaks once saved.
  const hasLineBreak = /[\r\n]/.test(value);
  const cells = targets.length ? targets : [fallback];
  const oneLineCell = hasLineBreak ? cells.find(cell => !tagFieldDefinitions[cell.key]?.multiline) : null;
  const tagUpdates = cells.filter(cell => cell.key !== "filename").flatMap(cell => {
    const track = state.tracks[targetForTrackId(cell.trackId, cell.key)?.row ?? row];
    return track ? [{ track, values: { [cell.key]: value } }] : [];
  });
  const valueError = oneLineCell
    ? `${tagFieldDefinitions[oneLineCell.key]?.label ?? "This field"} cannot hold line breaks. Remove them, or select only Comment or Lyrics cells.`
    : mergeTrackUpdates(tagUpdates).map(({ track, values }) => normalizeTrackValues(track, values).error).find(Boolean);
  if (valueError) {
    status(valueError);
    const input = body.querySelector("td.cell .cell-editor");
    input?.setAttribute("aria-invalid", "true");
    scheduleUiCallback(() => input?.focus());
    return false;
  }
  try {
    for (const target of cells) {
      if (target.key === "filename") filenameForTrack(state.tracks[targetForTrackId(target.trackId, target.key)?.row ?? row], value);
    }
  } catch (error) {
    status(error.message);
    const input = body.querySelector("td.cell .cell-editor");
    input?.setAttribute("aria-invalid", "true");
    scheduleUiCallback(() => input?.focus());
    return false;
  }
  const result = updateTracks(cells.map(({ trackId: targetId, key: targetKey }) => {
    const target = targetForTrackId(targetId, targetKey);
    if (!target) return null;
    const { row: targetRow } = target;
    const track = state.tracks[targetRow];
    return { track, values: { [targetKey]: targetKey === "filename" ? filenameForTrack(track, value) : value, dirty: true } };
  }).filter(Boolean));
  if (result === null) {
    const input = body.querySelector("td.cell .cell-editor");
    input?.setAttribute("aria-invalid", "true");
    scheduleUiCallback(() => input?.focus());
    return false;
  }
  stopEditing(); render();
  // updateTracks skips cells that already hold the typed value.
  if (result && targets.length > 1) status(`Changed ${result.toLocaleString()} cell${result === 1 ? "" : "s"}.`);
  // Re-establish grid focus after replacing the input so the cell selection,
  // rather than the input's text selection, is what remains visible.
  if (focusGrid) {
    window.getSelection()?.removeAllRanges();
    $("#grid-wrap").focus();
  }
  return true;
}
function finishActiveEdit() {
  if (!state.editing) return true;
  const input = body.querySelector("td.cell .cell-editor");
  return input ? commitEdit(input.value, false) : false;
}
function nextCellInRowOrder(row, column) {
  if (column < editable.length - 1) return { row, key: editable[column + 1] };
  if (row < state.tracks.length - 1) return { row: row + 1, key: editable[0] };
  return null;
}
function previousCellInRowOrder(row, column) {
  if (column > 0) return { row, key: editable[column - 1] };
  if (row > 0) return { row: row - 1, key: editable.at(-1) };
  return null;
}
function commitInputBlur(value) {
  const pending = pendingCellSelection;
  pendingCellSelection = null;
  const target = pending ? targetForTrackId(pending.trackId, pending.key) : null;
  if (!commitEdit(value, !target)) return;
  if (target) selectCell(target.row, target.key, pending.additive);
}
function editCell(row, key, preserveSelection = false, { replacing = false } = {}) {
  if (savingChanges || revertingSelection) return;
  if (key === "coverPath") { pickCover(row); return; }
  const track = state.tracks[row];
  if (!track) return;
  // A single-line input drops line breaks, so editing would silently flatten
  // a multi-line value in a field without a multi-line editor. Typing over it
  // replaces it.
  const maxLines = tagFieldDefinitions[key]?.multiline ?? 0;
  const multiline = maxLines > 0;
  if (!multiline && !replacing && /[\r\n]/.test(displayValue(track, key))) {
    status(`This ${tagFieldDefinitions[key].label} has line breaks, which Vauta cannot edit yet. Paste, Clear, and Replace still work.`);
    return;
  }
  if (!preserveSelection) {
    state.selected.clear(); clearSelectionClasses(); state.selected.addCell(track.id, key);
    invalidateSelectionBounds(); selectionAnchor = { row, key }; activeCell = { row, key };
  }
  revealRow(row);
  revealColumn(editable.indexOf(key));
  state.editing = { trackId: track.id, key }; render();
  const td = cellAt(row, editable.indexOf(key));
  if (!td) { stopEditing(); render(); return; }
  setCellSelected(td, true);
  const editTargets = preserveSelection ? selectedCells().filter(cell => cell.key !== "coverPath").length : 1;
  if (editTargets > 1) status(`Typing changes all ${editTargets.toLocaleString()} selected cells.`);
  const input = document.createElement(multiline ? "textarea" : "input");
  input.className = "cell-editor";
  input.value = displayValue(track, key);
  let fit = () => {};
  if (multiline) {
    input.setAttribute("aria-label", `${tagFieldDefinitions[key].label}. Shift+Enter adds a line.`);
    // An editor that grows past the grid's bottom edge scrolls the grid just
    // enough to show it, without pushing its own cell under the header.
    const reveal = () => {
      const gridBottom = grid.getBoundingClientRect().top + grid.clientHeight;
      const overflow = input.getBoundingClientRect().bottom - gridBottom;
      const room = td.getBoundingClientRect().top - selectionViewportTop();
      if (overflow > 0 && room > 0) grid.scrollTop += Math.min(overflow, room);
    };
    // Starts at the cell's height and grows with its lines, wrapped lines
    // included, up to the field's limit, then scrolls, so a short one-line
    // value edits like any other cell.
    fit = () => {
      input.rows = Math.min(maxLines, input.value.split("\n").length);
      while (input.rows < maxLines && input.scrollHeight > input.clientHeight) input.rows++;
      input.toggleAttribute("data-expanded", input.rows > 1);
      if (input.isConnected) reveal();
    };
    input.addEventListener("input", fit);
  }
  td.classList.toggle("multiline-editing", multiline);
  td.replaceChildren(input);
  if (multiline) fit();
  input.focus(); input.select();
  if (editTargets > 1) {
    const showPreview = () => { editPreview = input.value; refreshEditPreview(); };
    input.addEventListener("input", showPreview);
    showPreview();
  }
  input.addEventListener("keydown", e => {
    if (isImeKey(e)) return;
    // Shift+Enter adds a line break in a multi-line editor; Enter always saves.
    if (e.key === "Enter" && multiline && e.shiftKey) { e.stopPropagation(); return; }
    if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); commitEdit(input.value); }
    else if (e.key === "Tab") {
      e.preventDefault(); e.stopPropagation();
      const current = editingTarget();
      const next = current
        ? (e.shiftKey ? previousCellInRowOrder(current.row, editable.indexOf(key)) : nextCellInRowOrder(current.row, editable.indexOf(key)))
        : null;
      if (!commitEdit(input.value, false)) return;
      if (next) selectCell(next.row, next.key, false, { revealHorizontally: true }); else $("#grid-wrap").focus();
    } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stopEditing(); render(); $("#grid-wrap").focus(); }
  }); input.addEventListener("blur", () => commitInputBlur(input.value));
}
function pickCover(row) { return runPendingEdit(() => pickCoverImpl(row)); }
async function pickCoverImpl(row) {
  if (savingChanges || revertingSelection) return;
  const targetId = state.tracks[row]?.id;
  if (targetId === undefined) return;
  // Snapshot the selection before the native dialog so later selection changes
  // cannot redirect the chosen image. Re-resolve by stable track id afterwards.
  const coverTrackIds = [...new Set([targetId, ...selectedCells()
    .filter(({ key }) => key === "coverPath")
    .map(({ trackId }) => trackId)])];
  let path = null;
  try {
    path = await invoke("select_cover_art");
    if (!path) return;
    const coverTracks = coverTrackIds.map(id => state.tracksById.get(id)).filter(Boolean);
    await installCoverImage(path, coverTracks, {
      reportProgress: coverTracks.length > 1,
      successStatus: coverTracks.length > 1 ? `Changed cover art on ${coverTracks.length} tracks.` : "",
    });
  } catch (error) {
    statusError("Could not select cover art.", error);
  }
}
function appendTracks(incoming) {
  const newTracks = [];
  const rejectedIssues = [];
  for (const track of incoming) {
    if (state.trackPaths.has(trackFileIdentity(track))) {
      rejectedIssues.push({ path: track.path, reason: "Already open in Vauta.", category: "duplicate" });
      continue;
    }
    if (state.tracks.length + newTracks.length >= MAX_SESSION_TRACKS) break;
    const next = {
      ...track,
      id: state.nextTrackId++,
      originalFilename: track.filename,
      originalIndex: state.nextOriginalIndex++,
      coverPath: track.coverPath || "",
      coverKey: track.hasArtwork ? embeddedArtworkKey : "",
      coverPreviewPath: "",
      coverPreviewState: track.hasArtwork ? "idle" : "none",
      coverPreviewAssetFailures: 0,
      dirtyFields: {},
      dirty: false,
      coverChanged: false,
    };
    next.savedValues = savedValues(next);
    const budgetError = sessionTextBudget.admit([next]);
    if (budgetError) {
      rejectedIssues.push({ path: track.path, reason: budgetError, category: "access" });
      continue;
    }
    state.trackPaths.add(trackFileIdentity(track));
    newTracks.push(next);
  }
  if (!newTracks.length) return { addedTracks: newTracks, rejectedIssues };
  filenameContentWidthCache.append(newTracks);
  const sorting = state.sort.column && state.sort.direction !== 0;
  if (!sorting) {
    const start = state.tracks.length;
    state.tracks.push(...newTracks);
    newTracks.forEach((track, offset) => {
      state.tracksById.set(track.id, track);
      state.rowsByTrackId.set(track.id, start + offset);
    });
    trackStructureVersion += 1;
    dirtyCounter.bump();
    selectionControlsCacheValid = false;
  } else {
    const anchorId = state.tracks[selectionAnchor?.row]?.id;
    const activeId = state.tracks[activeCell?.row]?.id;
    newTracks.sort(compareTracks);
    state.tracks = mergeSortedTracks(state.tracks, newTracks, compareTracks);
    rebuildTrackIndexes({ trackPaths: false });
    dirtyCounter.bump();
    if (selectionAnchor) selectionAnchor = targetForTrackId(anchorId, selectionAnchor.key);
    if (activeCell) activeCell = targetForTrackId(activeId, activeCell.key);
    lastCellPointerDown = null;
    selectionRect = null;
    invalidateSelectionBounds();
    selectionControlsCacheValid = false;
  }
  find.refreshResults({ preserveViewport: true, reveal: false });
  applyColumnWidths();
  return { addedTracks: newTracks, rejectedIssues };
}
async function addPaths(paths) {
  if (startupRecoveryBlocked || !paths.length) return false;
  const jobId = `${Date.now()}-${crypto.randomUUID()}`;
  state.loadingJobs.set(jobId, { loaded: 0, issueCounts: emptyImportIssueCounts(), localIssues: [] });
  status("Scanning folders and reading tags…");
  try {
    const started = await invoke("load_tracks_incrementally", { paths, jobId });
    if (!started) status("Added files to the import queue.");
    return true;
  } catch (error) {
    state.loadingJobs.delete(jobId);
    statusError("Could not start import.", error);
    return false;
  }
}
const pendingLoadProgress = new Map();
let loadProgressScheduled = false;
function flushLoadProgress() {
  loadProgressScheduled = false;
  let added = 0;
  pendingLoadProgress.forEach(progress => {
    pendingLoadProgress.delete(progress.jobId);
    const job = state.loadingJobs.get(progress.jobId);
    if (!job) return;
    const appended = appendTracks(progress.tracks);
    job.loaded += appended.addedTracks.length;
    added += appended.addedTracks.length;
    for (const issue of appended.rejectedIssues) {
      job.issueCounts[issue.category] += 1;
      if (job.localIssues.length < MAX_IMPORT_ISSUE_DETAILS) job.localIssues.push(issue);
    }
    for (const track of appended.addedTracks) {
      if (!track.tagError) continue;
      job.issueCounts.tagRead += 1;
      if (job.localIssues.length < MAX_IMPORT_ISSUE_DETAILS) {
        job.localIssues.push({ path: track.path, reason: track.tagError, category: "tagRead" });
      }
    }
    if (progress.finished) {
      state.loadingJobs.delete(progress.jobId);
      const nativeCounts = { ...emptyImportIssueCounts(), ...progress.issueCounts };
      const counts = {
        unsupported: nativeCounts.unsupported,
        duplicate: nativeCounts.duplicate + job.issueCounts.duplicate,
        access: nativeCounts.access + job.issueCounts.access,
        tagRead: job.issueCounts.tagRead,
      };
      const issues = [...progress.issues, ...job.localIssues].slice(0, MAX_IMPORT_ISSUE_DETAILS);
      const notLoaded = counts.unsupported + counts.duplicate + counts.access;
      const issueTotal = notLoaded + counts.tagRead;
      const notLoadedWarning = notLoaded ? ` ${notLoaded} item${notLoaded === 1 ? " was" : "s were"} not loaded.` : "";
      const tagWarning = counts.tagRead ? ` ${counts.tagRead} track${counts.tagRead === 1 ? "" : "s"} loaded with unreadable metadata and cannot be saved.` : "";
      const finalStatus = progress.limitReached
        ? `Import stopped at Vauta's ${MAX_SESSION_TRACKS.toLocaleString()}-file import limit. ${state.tracks.length.toLocaleString()} tracks are open.${notLoadedWarning}${tagWarning}`
        : `Loaded ${job.loaded.toLocaleString()} track${job.loaded === 1 ? "" : "s"} after scanning ${progress.scanned.toLocaleString()} file${progress.scanned === 1 ? "" : "s"}.${notLoadedWarning}${tagWarning}`;
      if (issueTotal) {
        statusWithImportIssues(finalStatus, counts, issues);
      } else {
        status(finalStatus);
      }
    } else status(`Loaded ${job.loaded.toLocaleString()} track${job.loaded === 1 ? "" : "s"}; scanned ${progress.scanned.toLocaleString()} file${progress.scanned === 1 ? "" : "s"}…`);
  });
  if (added) render();
  void startupOpen.drainDeferredOpenPaths();
}
const trackLoadProgressListenerReady = listenWithRetry("track-load-progress", event => {
  const { jobId, tracks, scanned, loaded, finished, limitReached = false, issueCounts = emptyImportIssueCounts(), issues = [] } = event.payload;
  if (!state.loadingJobs.has(jobId)) return;
  const pending = pendingLoadProgress.get(jobId);
  if (pending) {
    pending.tracks.push(...tracks);
    pending.scanned = Math.max(pending.scanned, scanned);
    pending.loaded = Math.max(pending.loaded, loaded);
    pending.finished ||= finished;
    pending.limitReached ||= limitReached;
    pending.issueCounts = issueCounts;
    if (issues.length) pending.issues = [...issues];
  } else pendingLoadProgress.set(jobId, { jobId, tracks: [...tracks], scanned, loaded, finished, limitReached, issueCounts, issues: [...issues] });
  if (!loadProgressScheduled) {
    loadProgressScheduled = true;
    queueMicrotask(flushLoadProgress);
  }
});

const importDetailsModal = $("#import-details-modal");
function closeImportDetails() {
  hideModal(importDetailsModal);
  $("#not-loaded-list").replaceChildren();
  $("#loaded-warning-list").replaceChildren();
}
function importIssueListItem(issue) {
    const item = document.createElement("li");
    const path = document.createElement("span");
    const folder = document.createElement("span");
    const reason = document.createElement("span");
    path.className = "import-issue-path";
    folder.className = "import-issue-folder";
    reason.className = "import-issue-reason";
    // The filename leads because it identifies the file; the folder follows for locating it.
    const separator = Math.max(issue.path.lastIndexOf("/"), issue.path.lastIndexOf("\\"));
    path.textContent = issue.path.slice(separator + 1) || issue.path;
    // The left-to-right mark keeps the leading slash in place inside the right-to-left box that cuts the start.
    folder.textContent = separator > 0 ? `\u200e${issue.path.slice(0, separator)}` : "";
    path.title = issue.path;
    const presentation = errorPresentation(issue.reason, issue.category === "tagRead" ? "This file was loaded, but its metadata could not be read." : "This file could not be loaded.");
    reason.textContent = issue.diagnostic ? errorDetails(issue.reason) : presentation.message;
    item.append(path, reason);
    if (folder.textContent) item.append(folder);
    if (!issue.diagnostic) appendErrorDetail(item, presentation);
    return item;
}
importDetailsButton.onclick = () => {
  if (statusErrorReport) {
    $("#import-details-title").textContent = "Error details";
    $("#import-details-summary").textContent = statusErrorReport.message;
    $("#not-loaded-section").classList.remove("hidden");
    $("#not-loaded-title").textContent = "Technical details";
    $("#not-loaded-list").classList.remove("hidden");
    $("#not-loaded-list").replaceChildren(importIssueListItem({ path: "", reason: statusErrorReport.detail, diagnostic: true }));
    $("#not-loaded-omitted").classList.add("hidden");
    $("#loaded-warning-section").classList.add("hidden");
    showModal(importDetailsModal, importDetailsButton);
    return;
  }
  if (!importIssueReport) return;
  $("#import-details-title").textContent = "Import details";
  const { counts, issues } = importIssueReport;
  const notLoadedCount = counts.unsupported + counts.duplicate + counts.access;
  const total = notLoadedCount + counts.tagRead;
  const shown = issues.length;
  const summaryParts = [];
  if (notLoadedCount) summaryParts.push(`${notLoadedCount} item${notLoadedCount === 1 ? " was" : "s were"} not loaded`);
  if (counts.tagRead) summaryParts.push(`${counts.tagRead} track${counts.tagRead === 1 ? " was" : "s were"} loaded with warnings`);
  const detailNote = shown < total
    ? ` Showing ${shown.toLocaleString()} detail${shown === 1 ? "" : "s"}; remaining details were omitted.` : "";
  $("#import-details-summary").textContent = `${summaryParts.join("; ")}.${detailNote}`;
  const notLoadedIssues = issues.filter(issue => issue.category !== "tagRead");
  const loadedWarningIssues = issues.filter(issue => issue.category === "tagRead");
  $("#not-loaded-section").classList.toggle("hidden", !notLoadedCount);
  $("#loaded-warning-section").classList.toggle("hidden", !counts.tagRead);
  $("#not-loaded-title").textContent = `Not loaded (${notLoadedCount.toLocaleString()})`;
  $("#loaded-warning-title").textContent = `Loaded with warnings (${counts.tagRead.toLocaleString()})`;
  $("#not-loaded-list").replaceChildren(...notLoadedIssues.map(importIssueListItem));
  $("#loaded-warning-list").replaceChildren(...loadedWarningIssues.map(importIssueListItem));
  $("#not-loaded-list").classList.toggle("hidden", !notLoadedIssues.length);
  $("#loaded-warning-list").classList.toggle("hidden", !loadedWarningIssues.length);
  $("#not-loaded-omitted").classList.toggle("hidden", !notLoadedCount || notLoadedIssues.length > 0);
  $("#loaded-warning-omitted").classList.toggle("hidden", !counts.tagRead || loadedWarningIssues.length > 0);
  showModal(importDetailsModal, importDetailsButton);
};
$("#close-import-details").onclick = closeImportDetails;
importDetailsModal.addEventListener("pointerdown", event => {
  if (event.target === importDetailsModal) closeImportDetails();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || importDetailsModal.classList.contains("hidden")) return;
  event.preventDefault();
  closeImportDetails();
});

const openModal = $("#open-modal");
const isMacOS = navigator.platform.startsWith("Mac");
$("#macos-empty-actions").classList.toggle("hidden", !isMacOS);
$("#other-platform-empty-actions").classList.toggle("hidden", isMacOS);
let nativePickerOpen = false;
async function selectImportPaths(command, failureMessage) {
  if (startupRecoveryBlocked || nativePickerOpen) return;
  if (filenameRenameInProgress) return;
  nativePickerOpen = true;
  try {
    const paths = await invoke(command);
    if (paths?.length) addPaths(paths);
  } catch (error) {
    statusError(`${failureMessage}.`, error);
  } finally {
    nativePickerOpen = false;
  }
}
function selectFiles() {
  return selectImportPaths("select_audio_files", "Could not select audio files");
}
function selectFolders() {
  return selectImportPaths("select_directories", "Could not select folders");
}
function openMusic() {
  if (isMacOS) return selectImportPaths("select_music_paths", "Could not select files or folders");
  showModal(openModal);
}
openDirectory.onclick = openMusic;
openMusicEmpty.onclick = openMusic;
pickFilesEmpty.onclick = selectFiles;
pickFoldersEmpty.onclick = selectFolders;
$("#close-open-modal").onclick = () => hideModal(openModal);
$("#pick-files").onclick = () => { hideModal(openModal); void selectFiles(); };
$("#pick-folders").onclick = () => { hideModal(openModal); void selectFolders(); };
function updateDragSelection(clientX, clientY, clampToGrid = false) {
  if (!clampToGrid) {
    const cell = document.elementFromPoint(clientX, clientY)?.closest("td.cell");
    if (!cell || !body.contains(cell)) return;
    updateDragSelectionTarget({ row: +cell.dataset.row, key: cell.dataset.key });
    return;
  }
  const gridRect = grid.getBoundingClientRect();
  const headerBottom = selectionViewportTop();
  const projectedY = headerBottom + Math.max(0, Math.min(clientY - headerBottom, gridRect.bottom - headerBottom - 1e-6));
  const estimatedRow = selectionRowAtPoint(state.tracks.length, grid.scrollTop, projectedY, headerBottom, gridRect.bottom, rowHeight, true);
  const row = [estimatedRow - 1, estimatedRow, estimatedRow + 1].find(candidate => {
    const rect = renderedRowsByIndex.get(candidate)?.getBoundingClientRect();
    return rect && projectedY >= rect.top && projectedY < rect.bottom;
  }) ?? estimatedRow;
  const headerRects = [...table.tHead.querySelectorAll("th[data-column]")].map(header => header.getBoundingClientRect());
  let x = clientX;
  if (headerRects.length) x = Math.max(headerRects[0].left, Math.min(x, headerRects.at(-1).right - 1e-6));
  const column = headerRects.findIndex(rect => x >= rect.left && x < rect.right);
  if (!Number.isInteger(row) || row < 0 || column < 0) return;
  updateDragSelectionTarget({ row, key: editable[column] });
}
function updateDragSelectionTarget(target) {
  if (selectionAdditiveDrag) {
    const movedFromAnchor = target.row !== selectionAnchor.row || target.key !== selectionAnchor.key;
    if (movedFromAnchor) selectionDragMoved = true;
    else if (!selectionDragMoved) return;
  }
  selectRange(selectionAnchor, target, selectionAdditiveDrag, false, true);
  activeCell = target;
}
function selectionScrollVelocity(position, start, end) {
  return position < start ? -Math.min(28, 5 + (start - position) * 0.45) : position > end ? Math.min(28, 5 + (position - end) * 0.45) : 0;
}
function selectionViewportTop() {
  return table.tHead.rows[0]?.cells[0].getBoundingClientRect().bottom ?? grid.getBoundingClientRect().top + HEADER_HEIGHT;
}
function paintDragSelectionFrame() {
  selectionPaintFrame = null;
  if (!selectionDrag || !selectionPointer) return;
  const rect = grid.getBoundingClientRect();
  const selectionTop = selectionViewportTop();
  const dx = selectionScrollVelocity(selectionPointer.x, rect.left, rect.right);
  const dy = selectionScrollVelocity(selectionPointer.y, selectionTop, rect.bottom);
  const autoScrolling = dx !== 0 || dy !== 0;
  if (autoScrolling) {
    grid.scrollBy(dx, dy);
    render();
  }
  updateDragSelection(selectionPointer.x, selectionPointer.y, autoScrolling);
  if (autoScrolling) selectionPaintFrame = scheduleUiCallback(paintDragSelectionFrame);
}
function scheduleSelectionPaint() {
  if (selectionPaintFrame === null) selectionPaintFrame = scheduleUiCallback(paintDragSelectionFrame);
}
function flushSelectionPaint() {
  if (!selectionPointer) return;
  if (selectionPaintFrame !== null) cancelUiCallback(selectionPaintFrame);
  selectionPaintFrame = null;
  const rect = grid.getBoundingClientRect();
  const selectionTop = selectionViewportTop();
  const outsideGrid = selectionPointer.x < rect.left || selectionPointer.x >= rect.right || selectionPointer.y < selectionTop || selectionPointer.y >= rect.bottom;
  updateDragSelection(selectionPointer.x, selectionPointer.y, outsideGrid);
}
body.addEventListener("pointerdown", e => {
  const td = e.target.closest("td.cell"); if (!td || savingChanges) return;
  if (e.button !== 0) return;
  const target = { row: +td.dataset.row, key: td.dataset.key };
  if (state.editing) {
    const editing = editingTarget();
    if (!editing || target.row !== editing.row || target.key !== editing.key) {
      const targetId = state.tracks[target.row]?.id;
      if (targetId !== undefined) pendingCellSelection = { trackId: targetId, key: target.key, additive: e.metaKey || e.ctrlKey };
    }
    return;
  }
  const now = performance.now();
  if (lastCellPointerDown && lastCellPointerDown.row === target.row && lastCellPointerDown.key === target.key && now - lastCellPointerDown.time < 500) {
    lastCellPointerDown = null;
    e.preventDefault();
    cancelSelectionDrag();
    editCell(target.row, target.key);
    return;
  }
  lastCellPointerDown = { ...target, time: now };
  e.preventDefault();
  cancelSelectionDrag();
  try { body.setPointerCapture(e.pointerId); } catch { /* Pointer capture is unavailable for some synthetic events. */ }
  activeCell = target;
  selectionAdditiveDrag = false; selectionDragMoved = false;
  if (e.shiftKey && selectionAnchor) { selectRange(selectionAnchor, target, false, true); selectionDrag = true; }
  else if (e.metaKey || e.ctrlKey) { selectionAnchor = target; selectionRect = null; selectionAdditiveDrag = true; selectionDrag = true; }
  else { selectionAnchor = target; selectRange(target, target, false, true); selectionDrag = true; }
  selectionPointerId = e.pointerId;
  selectionDragOrigin = { x: e.clientX, y: e.clientY };
  selectionDragStartScrollTop = grid.scrollTop;
  ignoreGridClick = true; $("#grid-wrap").focus();
});
body.addEventListener("selectstart", e => { if (!state.editing && !e.target.closest(".cell-editor")) e.preventDefault(); });
window.addEventListener("pointermove", e => {
  if (!selectionDrag || !selectionAnchor || e.pointerId !== selectionPointerId) return;
  const latest = e.getCoalescedEvents?.().at(-1) || e;
  const pointer = { x: latest.clientX, y: latest.clientY };
  const movedEnough = selectionPointer !== null || !selectionDragOrigin
    || Math.hypot(pointer.x - selectionDragOrigin.x, pointer.y - selectionDragOrigin.y) >= SELECTION_DRAG_THRESHOLD;
  if (movedEnough) selectionPointer = pointer;
  if (e.buttons === 0) { finishSelectionDrag(e); return; }
  if (!movedEnough) return;
  scheduleSelectionPaint();
});
function finishSelectionDrag(event) {
  if (!selectionDrag || (event?.pointerId !== undefined && event.pointerId !== selectionPointerId)) return;
  if (selectionPointer && (event?.type === "pointerup" || event?.type === "mouseup")) selectionPointer = { x: event.clientX, y: event.clientY };
  flushSelectionPaint();
  if (selectionAdditiveDrag && !selectionDragMoved && selectionAnchor) toggleCell(selectionAnchor.row, selectionAnchor.key);
  if (selectionControlsFrame !== null) cancelUiCallback(selectionControlsFrame);
  selectionControlsFrame = null;
  updateSelectionControls();
  const gridScrolled = grid.scrollTop !== selectionDragStartScrollTop;
  cancelSelectionDrag();
  if (gridScrolled) render();
}
window.addEventListener("pointerup", finishSelectionDrag);
window.addEventListener("pointercancel", finishSelectionDrag);
window.addEventListener("mouseup", finishSelectionDrag);
window.addEventListener("pointerover", event => {
  if (!selectionDrag || event.pointerId !== selectionPointerId || event.buttons !== 0) return;
  selectionPointer = { x: event.clientX, y: event.clientY };
  finishSelectionDrag(event);
});
body.addEventListener("lostpointercapture", event => {
  if (event.buttons === 0 || event.buttons === undefined) finishSelectionDrag(event);
});
window.addEventListener("blur", () => { ignoreGridClick = false; finishSelectionDrag(); });
document.addEventListener("visibilitychange", () => { if (document.hidden) finishSelectionDrag(); });
body.addEventListener("click", e => { const td = e.target.closest("td.cell"); if (!td) return; if (ignoreGridClick) { ignoreGridClick = false; return; } const editing = editingTarget(); if (editing && +td.dataset.row === editing.row && td.dataset.key === editing.key) return; selectCell(+td.dataset.row, td.dataset.key, e.metaKey || e.ctrlKey); });
body.addEventListener("dblclick", e => { const td = e.target.closest("td.cell"); if (td && !state.editing) { e.preventDefault(); editCell(+td.dataset.row, td.dataset.key); } });
body.addEventListener("contextmenu", e => {
  if (e.target.closest("input, textarea, [contenteditable=true]")) return;
  const td = e.target.closest("td.cell");
  if (!td || savingChanges || revertingSelection) return;
  e.preventDefault();
  openCellContextMenu({ row: +td.dataset.row, key: td.dataset.key }, e.clientX, e.clientY);
});
function openCellContextMenu(target, x, y) {
  const targetTrack = state.tracks[target.row];
  if (!targetTrack) return;
  if (state.editing) {
    const input = body.querySelector("td.cell .cell-editor");
    const editing = editingTarget();
    commitEdit(input?.value ?? (editing ? displayValue(state.tracks[editing.row], editing.key) : ""), false);
  }
  if (!state.selected.hasCell(targetTrack.id, target.key)) selectCell(target.row, target.key);
  previewContextAction.classList.toggle("hidden", target.key !== "coverPath" || !targetTrack?.hasArtwork);
  extractCoverContextAction.classList.toggle("hidden", target.key !== "coverPath" || !targetTrack?.hasArtwork);
  updateSelectionControls();
  updateContextMenuActions();
  cellContextMenu.show({ trackId: targetTrack.id, key: target.key }, x, y);
}
function openContextMenuForActiveCell(target) {
  if (revealRow(target.row)) render();
  revealColumn(editable.indexOf(target.key));
  const rect = (cellAt(target.row, editable.indexOf(target.key)) ?? grid).getBoundingClientRect();
  openCellContextMenu(target, rect.left, rect.bottom);
}
// Tauri's WebView otherwise exposes its built-in Reload menu outside a cell.
document.addEventListener("contextmenu", e => {
  if (e.target.closest("input, textarea, [contenteditable=true]")) return;
  e.preventDefault();
});
const cellContextMenu = installCellContextMenu({
  document, window, menu: contextMenu, grid, targetForTrackId, runAction: runContextMenuAction,
});
const columnContextMenu = installColumnContextMenu({
  document, window, menu: $("#column-context-menu"), togglePin: togglePinnedField,
});
function pinnableHeaderField(element) {
  const column = element.closest?.("th[data-column]")?.dataset.column;
  return pinnableColumns.find(field => tagFieldDefinitions[field].column === column && editable.includes(field)) ?? null;
}
table.tHead.addEventListener("contextmenu", event => {
  const field = pinnableHeaderField(event.target);
  if (!field) return;
  event.preventDefault();
  columnContextMenu.show({ field, pinned: pinnedColumn === field }, event.clientX, event.clientY, grid);
});
table.tHead.addEventListener("keydown", event => {
  if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
  const button = event.target.closest?.(".column-sort");
  const field = button && pinnableHeaderField(button);
  if (!field) return;
  // The grid's own handler would otherwise open the cell menu for the selected cell.
  event.preventDefault();
  event.stopPropagation();
  const rect = button.getBoundingClientRect();
  columnContextMenu.show({ field, pinned: pinnedColumn === field }, rect.left, rect.bottom, button);
});
function runContextMenuAction(action, target) {
  if (savingChanges || revertingSelection) return;
  if (action === "edit") editCell(target.row, target.key);
  else if (action === "revert") void revertSelection();
  else if (action === "clear") void clearCells(selectedCells());
  else if (action === "remove") requestTrackRemoval(selectedRows().map(row => state.tracks[row]).filter(Boolean));
  else if (action === "copy") void copySelection();
  else if (action === "paste") void pasteSelection();
  else if (action === "preview") {
    const track = state.tracks[target.row];
    if (track?.hasArtwork) void previewCoverArt(track, { selectionKey: target.key });
  } else if (action === "extract-cover") {
    const track = state.tracks[target.row];
    if (track?.hasArtwork) void extractCoverArt(track);
  }
}
// Menu key hints come from the same table as the shortcuts sheet.
const shortcutHint = id => shortcutKeys(id, navigator.platform)[0];
$("#find-action").title = `Find tracks (${shortcutHint("find")})`;
findMenu.querySelector('[data-find-mode="find"] kbd').textContent = shortcutHint("find");
findMenu.querySelector('[data-find-mode="replace"] kbd').textContent = shortcutHint("replace");
for (const id of ["preview", "edit", "copy", "paste", "revert", "clear"]) {
  contextMenu.querySelector(`[data-shortcut="${id}"]`).textContent = shortcutHint(id);
}
const shortcutsModal = $("#shortcuts-modal");
const showShortcutsAction = $("#show-shortcuts");
$("#show-shortcuts-key").textContent = shortcutHint("shortcuts");
showShortcutsAction.title = `Keyboard shortcuts (${shortcutHint("shortcuts")})`;
renderShortcutSheet(document, $("#shortcut-groups"), navigator.platform);
function shortcutsOpen() {
  return !shortcutsModal.classList.contains("hidden");
}
function showShortcuts() {
  if (shortcutsOpen() || document.querySelector(".modal:not(.hidden)")) return;
  // Commit a cell edit first, as Settings does. Its editor would otherwise
  // commit on blur and pull focus back to the grid behind the sheet. An edit
  // that fails validation keeps its editor and the sheet stays closed.
  const editing = Boolean(state.editing);
  if (editing && !finishActiveEdit()) return;
  showModal(shortcutsModal, editing ? $("#grid-wrap") : null);
}
function closeShortcuts() {
  if (shortcutsOpen()) hideModal(shortcutsModal);
}
// The global shortcut handler owns this key, so one press never closes and reopens the sheet.
function toggleShortcuts() {
  if (!shortcutsOpen()) showShortcuts();
  else if (!document.querySelector(".modal:not(.hidden):not(#shortcuts-modal)")) closeShortcuts();
}
// Cmd or Ctrl with / toggles the sheet. Keyboards that need Shift for "/" report "?".
function isShortcutsKey(event) {
  return (event.metaKey || event.ctrlKey) && !event.altKey && (event.key === "/" || event.key === "?");
}
showShortcutsAction.onclick = showShortcuts;
$("#close-shortcuts").onclick = closeShortcuts;
shortcutsModal.addEventListener("pointerdown", event => {
  if (event.target === shortcutsModal) closeShortcuts();
});
document.addEventListener("keydown", event => {
  if (!shortcutsOpen() || document.querySelector(".modal:not(.hidden):not(#shortcuts-modal)")) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeShortcuts();
  }
});
const coverPreviewModal = $("#cover-preview-modal");
const coverPreviewCard = $("#cover-preview-card");
const coverPreviewImage = $("#cover-preview-image");
const coverPreviewLoading = $("#cover-preview-loading");
const coverPreviewEmpty = $("#cover-preview-empty");
const coverPreviewEmptyTitle = $("#cover-preview-empty-title");
const coverPreviewTitle = $("#cover-preview-title");
const coverPreviewMeta = $("#cover-preview-meta");
const previousCoverPreviewAction = $("#previous-cover-preview");
const nextCoverPreviewAction = $("#next-cover-preview");
const replaceCoverPreviewAction = $("#replace-cover-preview");
const extractCoverPreviewAction = $("#extract-cover-preview");
// A slow cover load dims the previous image only after this delay, so stepping
// between covers that load at once never flashes a loading state.
const COVER_PREVIEW_PENDING_DELAY_MS = 150;
let coverPreviewRequest = 0;
let activeCoverPreviewPath = null;
// The preview follows a track by its stable id, because edits replace track objects.
let coverPreviewTrackId = null;
let coverPreviewSelectionKey = "coverPath";
let coverPreviewShownCover = null;
let coverPreviewPendingTimer = null;
function coverPreviewOpen() {
  return !coverPreviewModal.classList.contains("hidden");
}
function coverPreviewTrack() {
  return coverPreviewTrackId === null ? null : state.tracksById.get(coverPreviewTrackId) || null;
}
// Another dialog, such as the artwork undo prompt, can open over the preview.
function coverPreviewIsTopmost() {
  return coverPreviewOpen() && !document.querySelector(".modal:not(.hidden):not(#cover-preview-modal)");
}
function releaseCoverPreviewPath() {
  if (!activeCoverPreviewPath) return;
  releaseActiveTempCoverPath(activeCoverPreviewPath);
  activeCoverPreviewPath = null;
}
function clearCoverPreviewPending() {
  clearTimeout(coverPreviewPendingTimer);
  coverPreviewPendingTimer = null;
  coverPreviewCard.classList.remove("pending");
}
function closeCoverPreview() {
  coverPreviewRequest += 1;
  clearCoverPreviewPending();
  coverPreviewImage.removeAttribute("src");
  releaseCoverPreviewPath();
  coverPreviewTrackId = null;
  coverPreviewShownCover = null;
  extractCoverPreviewAction.disabled = true;
  hideModal(coverPreviewModal);
}
async function extractCoverArt(track, existingPath = null) {
  if (!track?.hasArtwork) return;
  let path = null;
  let retained = false;
  try {
    path = existingPath || track.coverPath || await ensureTrackCover(track);
    if (!path) return status("This cover art could not be loaded.");
    retained = retainActiveTempCoverPath(path);
    const destination = await invoke("extract_cover_art", { sourcePath: path });
    if (destination) status("Saved cover art.");
  } catch (error) {
    statusError("Could not save cover art.", error);
  } finally {
    if (retained) releaseActiveTempCoverPath(path, false);
  }
}
function showCoverPreviewState(view, emptyTitle = "") {
  coverPreviewImage.classList.toggle("hidden", view !== "image");
  coverPreviewLoading.classList.toggle("hidden", view !== "loading");
  coverPreviewEmpty.classList.toggle("hidden", view !== "empty");
  if (view === "empty") {
    coverPreviewImage.removeAttribute("src");
    coverPreviewEmptyTitle.textContent = emptyTitle;
  }
}
// The caption names the track and its album, so stepping shows which cover is open.
function updateCoverPreviewChrome(track) {
  const row = state.rowsByTrackId.get(track.id);
  coverPreviewTitle.textContent = track.title || track.filename || "";
  coverPreviewMeta.textContent = [track.artist, track.album].filter(Boolean).join(" · ");
  previousCoverPreviewAction.disabled = !(row > 0);
  nextCoverPreviewAction.disabled = !(row < state.tracks.length - 1);
}
async function loadCoverPreview(track, { keepImage = false } = {}) {
  const request = ++coverPreviewRequest;
  coverPreviewShownCover = currentCoverKey(track);
  releaseCoverPreviewPath();
  extractCoverPreviewAction.disabled = true;
  clearCoverPreviewPending();
  coverPreviewImage.alt = track.album ? `Cover art for ${track.album}` : `Cover art for ${track.filename}`;
  if (!track.hasArtwork) {
    showCoverPreviewState("empty", "No cover art");
    return;
  }
  if (keepImage && !coverPreviewImage.classList.contains("hidden")) {
    coverPreviewPendingTimer = setTimeout(() => {
      if (request === coverPreviewRequest) coverPreviewCard.classList.add("pending");
    }, COVER_PREVIEW_PENDING_DELAY_MS);
  } else {
    coverPreviewImage.removeAttribute("src");
    showCoverPreviewState("loading");
  }
  const path = track.coverPath || await ensureTrackCover(track);
  if (request !== coverPreviewRequest || !coverPreviewOpen()) return;
  if (!path) {
    clearCoverPreviewPending();
    showCoverPreviewState("empty", "Cover art could not be loaded");
    return;
  }
  if (retainActiveTempCoverPath(path)) activeCoverPreviewPath = path;
  extractCoverPreviewAction.disabled = !activeCoverPreviewPath;
  coverPreviewImage.onload = () => {
    if (request !== coverPreviewRequest) return;
    clearCoverPreviewPending();
    showCoverPreviewState("image");
  };
  coverPreviewImage.onerror = () => {
    if (request !== coverPreviewRequest) return;
    clearCoverPreviewPending();
    extractCoverPreviewAction.disabled = true;
    showCoverPreviewState("empty", "Cover art could not be displayed");
  };
  coverPreviewImage.src = assetUrl(path);
}
// Opens the preview on a track, or moves an open preview to it. The selection
// column is kept so stepping leaves the grid on the same column of the new row.
async function previewCoverArt(track, { selectionKey = coverPreviewSelectionKey } = {}) {
  const opening = !coverPreviewOpen();
  coverPreviewTrackId = track.id;
  if (opening) coverPreviewSelectionKey = selectionKey;
  updateCoverPreviewChrome(track);
  if (opening) showModal(coverPreviewModal);
  await loadCoverPreview(track, { keepImage: !opening });
}
function stepCoverPreview(delta) {
  const track = coverPreviewTrack();
  if (!track || !coverPreviewIsTopmost()) return;
  const row = state.rowsByTrackId.get(track.id) + delta;
  const next = state.tracks[row];
  if (!next) return;
  const key = editable.includes(coverPreviewSelectionKey) ? coverPreviewSelectionKey : "coverPath";
  selectCell(row, key, false, { revealHorizontally: true, focusGrid: false });
  void previewCoverArt(next);
}
// Every render runs this, so a replaced, pasted, dropped, undone, or reverted
// cover appears in the open preview, and a removed track closes it.
function syncCoverPreview() {
  if (coverPreviewTrackId === null || !coverPreviewOpen()) return;
  const track = coverPreviewTrack();
  if (!track) { closeCoverPreview(); return; }
  updateCoverPreviewChrome(track);
  if (currentCoverKey(track) !== coverPreviewShownCover) void loadCoverPreview(track, { keepImage: true });
}
syncOpenCoverPreview = syncCoverPreview;
// Undo and Redo clear the grid selection; the open preview keeps its row selected.
function restoreCoverPreviewSelection() {
  const track = coverPreviewTrack();
  const row = track ? state.rowsByTrackId.get(track.id) : undefined;
  if (row === undefined || !coverPreviewOpen()) return;
  const key = editable.includes(coverPreviewSelectionKey) ? coverPreviewSelectionKey : "coverPath";
  if (!state.selected.hasCell(track.id, key)) selectCell(row, key, false, { focusGrid: false });
}
// An open cover preview takes any drop, so its card is the hover target. The
// drop preview marks a target only while the drag holds an image, so audio and
// other files never light the card.
function artworkHoverTarget(position) {
  if (coverPreviewDropTrackId() !== undefined) return coverPreviewCard;
  return document.querySelector(".modal:not(.hidden)") ? null : artworkDropTarget(document, position);
}
function coverPreviewDropTrackId() {
  return coverPreviewTrackId !== null && coverPreviewIsTopmost() ? coverPreviewTrackId : undefined;
}
// Replaces the previewed track's cover only, never the rest of the grid selection.
function replacePreviewedCover(source) {
  const trackId = coverPreviewTrackId;
  // A drop onto the preview is refused during a filename rename, so Replace and paste are too.
  if (trackId === null || savingChanges || revertingSelection || filenameRenameInProgress) return Promise.resolve();
  const pasting = source === "paste";
  return runPendingEdit(async () => {
    try {
      if (pasting) status("Processing pasted artwork…");
      const path = await invoke(pasting ? "paste_cover_art_from_clipboard" : "select_cover_art");
      if (!path) return;
      const track = state.tracksById.get(trackId);
      await installCoverImage(path, track ? [track] : [], { successStatus: pasting ? "Pasted cover art." : "" });
    } catch (error) {
      statusError(pasting ? "Could not paste cover art." : "Could not select cover art.", error);
    }
  });
}
$("#close-cover-preview").onclick = closeCoverPreview;
previousCoverPreviewAction.onclick = () => stepCoverPreview(-1);
nextCoverPreviewAction.onclick = () => stepCoverPreview(1);
replaceCoverPreviewAction.onclick = () => { void replacePreviewedCover("pick"); };
$("#choose-cover-preview").onclick = () => { void replacePreviewedCover("pick"); };
extractCoverPreviewAction.onclick = () => {
  const track = coverPreviewTrack();
  if (track && activeCoverPreviewPath) void extractCoverArt(track, activeCoverPreviewPath);
};
coverPreviewModal.addEventListener("pointerdown", event => {
  if (event.target === coverPreviewModal || event.target.classList?.contains("cover-preview-stage")) closeCoverPreview();
});
// A clicked button leaves focus on the card, so Space still closes the preview
// afterwards. Keyboard focus reaches the buttons with Tab as usual.
coverPreviewModal.addEventListener("mousedown", event => {
  if (event.target.closest?.("button")) event.preventDefault();
});
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || !coverPreviewIsTopmost() || event.metaKey || event.ctrlKey || event.altKey) return;
  // Space closes the preview like Quick Look, unless the keyboard is on one of its buttons.
  const buttonFocused = event.target?.matches?.("button:focus-visible");
  if (event.key === "Escape" || event.key === " " && !buttonFocused) {
    event.preventDefault();
    if (!event.repeat) closeCoverPreview();
  } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
    event.preventDefault();
    stepCoverPreview(-1);
  } else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
    event.preventDefault();
    stepCoverPreview(1);
  }
});
// Focus is inside the preview, so the grid's paste handler leaves this paste alone.
document.addEventListener("paste", event => {
  if (!coverPreviewIsTopmost()) return;
  event.preventDefault();
  void replacePreviewedCover("paste");
}, true);
$("#clear-tag").onclick = () => { if (savingChanges || revertingSelection || !state.selected.size) return; void clearCells(selectedCells()); };
let pendingRemovalTracks = null;
function removeRowsUnchecked(rows) {
  if (savingChanges || revertingSelection) return;
  const action = { type: "remove", removed: state.tracks.flatMap((track, index) => rows.has(index) ? [{ index, track: structuredClone(track) }] : []) };
  if (!applyAction(action, true)) return;
  record(action); clearSelection(); cancelSelectionDrag(); render();
}
function removeTracks(tracks, onlyClean = false) {
  const ids = new Set(tracks.filter(track => !onlyClean || !track.dirty).map(track => track.id));
  if (!ids.size) return tracks.length;
  removeRowsUnchecked(new Set(state.tracks.flatMap((track, index) => ids.has(track.id) ? [index] : [])));
  return tracks.length - ids.size;
}
function requestTrackRemoval(tracks) {
  if (savingChanges || revertingSelection) return;
  if (!tracks.length) return status("Select cells in the tracks you want to remove.");
  const changed = tracks.filter(track => track.dirty).length;
  if (!changed) return removeTracks(tracks);
  pendingRemovalTracks = tracks;
  $("#remove-warning").textContent = removalWarning(changed, tracks.length);
  showModal(removeModal);
}
$("#remove-rows").onclick = () => {
  requestTrackRemoval(selectedRows().map(row => state.tracks[row]).filter(Boolean));
};
cleanList.onclick = () => {
  closeToolsMenu();
  if (savingChanges || revertingSelection) return;
  const cleanTracks = state.tracks.filter(track => !track.dirty);
  if (!cleanTracks.length) return status("Only tracks with unsaved changes remain in the list.");
  removeTracks(cleanTracks);
  status(`Removed ${cleanTracks.length} unchanged track${cleanTracks.length === 1 ? "" : "s"} from the list.`);
};
$("#cancel-remove").onclick = () => { pendingRemovalTracks = null; hideModal(removeModal); };
$("#confirm-remove").onclick = () => {
  if (pendingRemovalTracks) removeTracks(pendingRemovalTracks);
  pendingRemovalTracks = null;
  hideModal(removeModal);
};
$("#save-and-remove").onclick = async () => {
  const tracks = pendingRemovalTracks;
  if (!tracks) return;
  pendingRemovalTracks = null;
  hideModal(removeModal);
  await saveAll(tracks, { removeAfterSave: true });
};
let saveFailureRecords = [];
let saveRemovalIds = new Set();
function showSaveErrors() {
  const eligible = authoritativeRetryTargets(state.tracksById, saveFailureRecords);
  const eligibleIds = new Set(eligible.map(({ track }) => track.id));
  const list = $("#save-error-list");
  list.replaceChildren(...saveFailureRecords.map(({ trackId, filename, error }) => {
    filename = state.tracksById.get(trackId)?.filename || filename;
    const item = document.createElement("li");
    const file = document.createElement("span");
    const reason = document.createElement("span");
    file.className = "save-error-file";
    reason.className = "save-error-reason";
    file.textContent = filename;
    const presentation = errorPresentation(error, "This file could not be saved.");
    reason.textContent = presentation.message;
    item.append(file, reason);
    appendErrorDetail(item, presentation);
    if (eligibleIds.has(trackId)) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Save Vauta values";
      button.dataset.trackId = trackId;
      button.setAttribute("aria-label", `Save Vauta values for ${filename}`);
      button.onclick = () => { void retryAuthoritativeSave(new Set([trackId])); };
      item.append(button);
    }
    return item;
  }));
  $("#save-overwrite-warning").classList.toggle("hidden", !eligible.length);
  saveErrorModal.setAttribute("aria-describedby", eligible.length ? "save-error-summary save-overwrite-warning" : "save-error-summary");
  const bulk = $("#save-vauta-values-all");
  bulk.classList.toggle("hidden", eligible.length < 2);
  bulk.textContent = `Save Vauta values for all ${eligible.length} files`;
  updateControls();
  showModal(saveErrorModal);
}
async function retryAuthoritativeSave(ids = null) {
  if (startupRecoveryBlocked || savingChanges || saveWaiting || revertingSelection || filenameRenameInProgress) return status("Wait for the current operation to finish before retrying the save.");
  const targets = authoritativeRetryTargets(state.tracksById, saveFailureRecords, ids);
  if (!targets.length) { showSaveErrors(); return status("These files cannot be retried with the previous result. Save again to check them."); }
  const overwriteRevisions = new Map(targets.map(({ track, overwriteSourceRevision }) => [track.id, overwriteSourceRevision]));
  await saveAll(targets.map(({ track }) => track), { overwriteRevisions });
}
$("#save-vauta-values-all").onclick = () => { void retryAuthoritativeSave(); };
let savingChanges = false;
let revertingSelection = false;
let activeSaveJob = null;
let closeRequestedAfterSave = false;
function continueQueuedClose() {
  if (!closeRequestedAfterSave) return;
  if (!saveErrorModal.classList.contains("hidden")) return status("Save finished with errors. Review them before closing.");
  closeRequestedAfterSave = false;
  requestAppClose();
}
function dismissSaveErrors() {
  saveFailureRecords = [];
  saveRemovalIds.clear();
  hideModal(saveErrorModal);
  continueQueuedClose();
}
$("#close-save-errors").onclick = dismissSaveErrors;
const pendingSaveProgress = { jobId: null, completed: 0, total: 0 };
let saveProgressFrame = null;
function flushSaveProgress() {
  saveProgressFrame = null;
  const { jobId, completed, total } = pendingSaveProgress;
  pendingSaveProgress.jobId = null;
  if (jobId !== activeSaveJob || !total) return;
  const percent = Math.round((completed / total) * 100);
  progressBar.classList.toggle("indeterminate", percent === 0);
  progressBar.style.width = `${percent}%`;
  progressText.textContent = `Saving ${completed} of ${total} track${total === 1 ? "" : "s"}…`;
}
// Most saves finish before anyone could read a dialog, so the progress card
// blocks input at once but stays invisible, and fades in only for a save that
// is still running after the delay. A brief card flashed the whole window.
const SAVE_PROGRESS_REVEAL_DELAY_MS = 500;
let saveProgressRevealTimer = null;
function showSaveProgress() {
  progressModal.classList.remove("revealed");
  showModal(progressModal);
  // Take focus now, not on the next frame as other dialogs do, so keys typed
  // during the save cannot reach a focused field such as Find behind the card.
  progressCard.focus();
  saveProgressRevealTimer = setTimeout(() => {
    saveProgressRevealTimer = null;
    progressModal.classList.add("revealed");
  }, SAVE_PROGRESS_REVEAL_DELAY_MS);
}
function hideSaveProgress() {
  clearTimeout(saveProgressRevealTimer);
  saveProgressRevealTimer = null;
  hideModal(progressModal);
  progressModal.classList.remove("revealed");
}
void listenWithRetry("track-save-progress", event => {
  const { jobId, completed, total } = event.payload;
  if (jobId !== activeSaveJob || !total) return;
  pendingSaveProgress.jobId = jobId;
  pendingSaveProgress.completed = completed;
  pendingSaveProgress.total = total;
  if (saveProgressFrame === null) saveProgressFrame = requestAnimationFrame(flushSaveProgress);
}).catch(error => statusError("Save progress is unavailable.", error));
async function saveAll(tracksToSave = null, { overwriteRevisions = null, removeAfterSave = false, closeAfterSave = false } = {}) {
  if (startupRecoveryBlocked || savingChanges || saveWaiting || revertingSelection || filenameRenameInProgress) {
    status("Wait for the current operation to finish before saving.");
    return false;
  }
  saveWaiting = true;
  updateControls();
  await Promise.allSettled([...pendingEditOperations]);
  saveWaiting = false;
  updateControls();
  if (startupRecoveryBlocked || filenameRenameInProgress) {
    status("The save did not start. Wait for recovery or filename changes to finish, then save again.");
    return false;
  }
  if (!finishActiveEdit()) return false;
  const targets = tracksToSave ? tracksToSave.filter(track => state.tracksById.get(track.id) === track) : state.tracks;
  const retryTargets = overwriteRevisions ? new Map(authoritativeRetryTargets(state.tracksById, saveFailureRecords, new Set(overwriteRevisions.keys())).map(target => [target.track.id, target.overwriteSourceRevision])) : null;
  const changed = targets.filter(track => track.dirty && (!retryTargets || (retryTargets.has(track.id) && retryTargets.get(track.id) === overwriteRevisions.get(track.id))));
  if (!changed.length) {
    if (overwriteRevisions) { showSaveErrors(); status("These files cannot be retried with the previous result. Save again to check them."); return false; }
    saveFailureRecords = [];
    saveRemovalIds.clear();
    if (removeAfterSave) {
      const remaining = removeTracks(targets, true);
      status(`Removed ${targets.length - remaining} track${targets.length - remaining === 1 ? "" : "s"} from the list.`);
    } else status("There are no changes to save.");
    if (closeAfterSave) closeRequestedAfterSave = true;
    continueQueuedClose(); return true;
  }
  if (closeAfterSave) closeRequestedAfterSave = true;
  if (!overwriteRevisions) {
    saveFailureRecords = [];
    saveRemovalIds = new Set(removeAfterSave ? targets.map(track => track.id) : []);
  }
  const submitted = changed.map(track => {
    const snapshot = structuredClone(track);
    if (overwriteRevisions) snapshot.overwriteSourceRevision = overwriteRevisions.get(track.id);
    return snapshot;
  });
  const removeOnSuccess = removeAfterSave ? targets.filter(track => !track.dirty) : [];
  hideModal(saveErrorModal);
  const retainedCovers = submitted.map(track => track.coverPath).filter(path => retainActiveTempCoverPath(path));
  savingChanges = true;
  updateControls();
  activeSaveJob = `${Date.now()}-${crypto.randomUUID()}`;
  showSaveProgress();
  progressText.textContent = `Saving ${changed.length} track${changed.length === 1 ? "" : "s"}…`;
  progressBar.style.width = "0%";
  progressBar.classList.add("indeterminate");
  try {
    const result = await invoke("save_tracks", { tracks: submitted, jobId: activeSaveJob });
    if (!result || !Array.isArray(result.successful) || !Array.isArray(result.failed)) throw new Error("Vauta could not read the save result.");
    result.successful.forEach(({ index, path, sourceRevision, hasArtwork }) => {
      const track = changed[index];
      if (!track) return;
      const oldCoverPath = track.coverPath;
      acknowledgeTrackSave(track, submitted[index], path, sourceRevision, hasArtwork);
      if (oldCoverPath && oldCoverPath !== track.coverPath) queueTempCoverCleanup([oldCoverPath]);
      forgetTrackCoverLoads(track.id);
      if (saveRemovalIds.has(track.id)) removeOnSuccess.push(track);
      invalidateCells(track.id);
    });
    renameRemovalHistory(state.undo, state.redo, result.successful.map(({ index, path }) => ({ oldPath: submitted[index].canonicalPath || submitted[index].path, newPath: path, filename: submitted[index].filename })));
    enforceHistoryBudget();
    if (result.successful.length) dirtyCounter.bump();
    if (result.successful.length) selectionControlsCacheValid = false;
    if (result.successful.length) state.trackPaths = new Set(state.tracks.map(track => trackFileIdentity(track)));
    saveFailureRecords = mergeSaveFailures(saveFailureRecords, submitted, result.successful, result.failed);
    for (const id of state.saveErrors.keys()) if (!state.tracksById.has(id)) state.saveErrors.delete(id);
    for (const { index } of result.successful) state.saveErrors.delete(submitted[index]?.id);
    for (const { index, error } of result.failed) {
      const track = changed[index];
      if (!track) continue;
      state.saveErrors.set(track.id, errorPresentation(error, "This file could not be saved.").message);
      invalidateCells(track.id);
    }
    const saved = result.successful.length, failed = saveFailureRecords.length;
    status(failed ? `Saved ${saved} track${saved === 1 ? "" : "s"}; ${failed} ${failed === 1 ? "remains" : "remain"} unsaved.` : `Saved ${saved} track${saved === 1 ? "" : "s"}.`, failed ? "" : "success");
    render();
    if (failed) { if (!startupRecoveryBlocked) showSaveErrors(); return false; }
    return true;
  } catch (error) {
    console.error("Vauta save failed", error);
    statusError("Save failed.", error);
    if (saveFailureRecords.length && !startupRecoveryBlocked) showSaveErrors();
    return false;
  } finally {
    retainedCovers.forEach(path => releaseActiveTempCoverPath(path));
    if (saveProgressFrame !== null) {
      cancelAnimationFrame(saveProgressFrame);
      saveProgressFrame = null;
    }
    flushSaveProgress();
    activeSaveJob = null;
    savingChanges = false;
    if (removeOnSuccess.length) {
      removeTracks(removeOnSuccess, true);
      const removed = removeOnSuccess.filter(track => !state.tracksById.has(track.id));
      for (const track of removed) saveRemovalIds.delete(track.id);
      if (removed.length) status(`Removed ${removed.length} track${removed.length === 1 ? "" : "s"} from the list.${saveFailureRecords.length ? ` ${saveFailureRecords.length} track${saveFailureRecords.length === 1 ? "" : "s"} could not be saved and ${saveFailureRecords.length === 1 ? "remains" : "remain"} in the list.` : ""}`);
    }
    hideSaveProgress();
    updateControls();
    continueQueuedClose();
  }
}
saveButton.onclick = () => { void saveAll(); };
function firstVisibleCell() {
  const row = Math.min(state.tracks.length - 1, Math.ceil(grid.scrollTop / rowHeight));
  const headers = table.tHead.rows[0].cells;
  let column = editable.findIndex((_, index) => {
    const header = headers[index + 1];
    return header && header.offsetLeft + header.offsetWidth > grid.scrollLeft;
  });
  if (column < 0) column = 0;
  return { row, key: editable[column] };
}
// Where a movement key takes the active cell, or null for any other key.
// Cmd/Ctrl+Arrow goes to the edge of the grid. Home and End stay in the row,
// and with Cmd/Ctrl go to the first or last cell of the grid.
function cellForMoveKey(e, row, column) {
  const toEdge = e.metaKey || e.ctrlKey;
  const lastRow = state.tracks.length - 1;
  const lastColumn = editable.length - 1;
  // One row stays in view as context, so a page is a row short of the viewport.
  const pageRows = Math.max(1, Math.floor((viewportHeight() - HEADER_HEIGHT) / rowHeight) - 1);
  switch (e.key) {
    case "ArrowUp": row = toEdge ? 0 : row - 1; break;
    case "ArrowDown": row = toEdge ? lastRow : row + 1; break;
    case "ArrowLeft": column = toEdge ? 0 : column - 1; break;
    case "ArrowRight": column = toEdge ? lastColumn : column + 1; break;
    case "Home": column = 0; if (toEdge) row = 0; break;
    case "End": column = lastColumn; if (toEdge) row = lastRow; break;
    case "PageUp": if (toEdge) return null; row -= pageRows; break;
    case "PageDown": if (toEdge) return null; row += pageRows; break;
    default: return null;
  }
  return { row: Math.max(0, Math.min(lastRow, row)), column: Math.max(0, Math.min(lastColumn, column)) };
}
$("#grid-wrap").addEventListener("keydown", e => {
  if (isImeKey(e)) return;
  if (state.editing || savingChanges || revertingSelection) return;
  if (!state.selected.size) {
    if (state.tracks.length && (e.key === "Enter" || e.key.startsWith("Arrow")) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const first = firstVisibleCell();
      selectCell(first.row, first.key, false, { revealHorizontally: true });
      e.preventDefault();
    }
    return;
  }
  const activeTrack = activeCell ? state.tracks[activeCell.row] : null;
  const focused = activeCell && activeTrack && state.selected.hasCell(activeTrack.id, activeCell.key)
    ? activeCell
    : selectedTargets()[0];
  if (!focused) return;
  const { row: r, key } = focused;
  const col = editable.indexOf(key);
  const preserveSelection = state.selected.size > 1;
  const move = cellForMoveKey(e, r, col);
  if (e.key === "Delete" || e.key === "Backspace") {
    void clearCells(selectedCells());
    e.preventDefault();
  } else if (e.key === "Enter") {
    editCell(r, key, preserveSelection);
    e.preventDefault();
  } else if (e.key === "Tab") {
    const next = e.shiftKey ? previousCellInRowOrder(r, col) : nextCellInRowOrder(r, col);
    // At the first or last cell, Tab moves focus out of the grid.
    if (!next) return;
    selectCell(next.row, next.key, false, { revealHorizontally: true });
    e.preventDefault();
  } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
    openContextMenuForActiveCell(focused);
    e.preventDefault();
  } else if (move) {
    const target = { row: move.row, key: editable[move.column] };
    if (e.shiftKey) {
      selectRange(selectionAnchor || { row: r, key }, target, false, true);
      activeCell = target;
      if (revealRow(move.row)) render();
      revealColumn(move.column);
    } else selectCell(move.row, target.key, false, { revealHorizontally: true });
    e.preventDefault();
  } else if (e.key === " " && key === "coverPath" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
    // Space on an Art cell previews its cover, like Quick Look. In a text cell it still starts an edit.
    e.preventDefault();
    const track = state.tracks[r];
    if (track && !e.repeat) void previewCoverArt(track, { selectionKey: key });
  } else if (e.key.length === 1 && key !== "coverPath" && !e.metaKey && (!e.ctrlKey || e.altKey)) {
    editCell(r, key, preserveSelection, { replacing: true });
    const input = body.querySelector("td.cell .cell-editor");
    if (input) { input.value = e.key; input.setSelectionRange(1, 1); }
    e.preventDefault();
  }
});
async function copyCoverToSystemClipboard(track) {
  let retainedPath = null;
  try {
    const path = track.coverPath || await ensureTrackCover(track);
    if (!path) { status("This cover art could not be loaded."); return false; }
    if (retainActiveTempCoverPath(path)) retainedPath = path;
    await invoke("copy_cover_art_to_clipboard", { path }); status("Copied cover art.");
    return true;
  }
  catch (error) { console.error("Could not copy cover art to the system clipboard", error); statusError("Could not copy cover art.", error); }
  finally { releaseActiveTempCoverPath(retainedPath); }
  return false;
}
function selectedCellBounds() {
  if (!selectionBoundsCacheValid) {
    selectionBoundsCache = selectionBounds(state.selected, state.rowsByTrackId, editable);
    selectionBoundsCacheValid = true;
  }
  return selectionBoundsCache;
}
function selectionControls() {
  if (!selectionControlsCacheValid) {
    selectionControlsCache = selectionControlState(state.selected, state.tracksById, state.rowsByTrackId, editable, selectionRect ?? selectedCellBounds(), state.tracks);
    selectionControlsCacheValid = true;
  }
  return selectionControlsCache;
}
function selectedText() {
  const bounds = selectedCellBounds();
  return serializeSelectedText(state.tracks, state.selected, editable, bounds);
}
function selectionClipboardKind() {
  if (!state.selected.size || state.editing || savingChanges || revertingSelection) return null;
  const bounds = selectedCellBounds();
  if (!bounds || bounds.firstRow !== bounds.lastRow) return null;
  if (bounds.firstColumn === bounds.lastColumn && editable[bounds.firstColumn] === "coverPath") {
    return state.tracks[bounds.firstRow]?.hasArtwork ? "cover" : null;
  }
  return "text";
}
function updateSelectionControls() {
  const blocked = state.editing !== null || saveWaiting || savingChanges || revertingSelection;
  const selectedCount = state.selected.size;
  const copyEnabled = selectionClipboardKind() !== null;
  const pasteEnabled = selectedCount > 0 && !blocked;
  const controls = selectionControls();
  const revertEnabled = controls.revertable && !blocked;
  const clearEnabled = controls.clearable && !blocked;
  const removeEnabled = controls.removable && !blocked;
  selectionCount.textContent = selectedCount ? `${selectedCount.toLocaleString()} cell${selectedCount === 1 ? "" : "s"} selected` : "";
  selectionCount.classList.toggle("hidden", !selectedCount);
  $("#grid-wrap").classList.toggle("has-selection", selectedCount > 0);
  $("#copy-selected").disabled = !copyEnabled;
  $("#paste-selected").disabled = !pasteEnabled;
  $("#revert-selected").disabled = !revertEnabled;
  $("#clear-tag").disabled = !clearEnabled;
  $("#remove-rows").disabled = !removeEnabled;
  $("#clear-selection-action").disabled = selectedCount === 0 || blocked;
  copyContextAction.disabled = !copyEnabled;
  pasteContextAction.disabled = !pasteEnabled;
  revertContextAction.disabled = !revertEnabled;
  clearContextAction.disabled = !clearEnabled;
  removeContextAction.disabled = !removeEnabled;
}
function updateContextMenuActions() {
  const targets = selectedTargets();
  revertContextAction.querySelector("[data-label]").textContent = "Revert to saved";
  const clearable = targets.filter(({ key }) => key !== "filename");
  const clearVisible = clearable.length > 0;
  clearContextAction.classList.toggle("hidden", !clearVisible);
  clearContextSeparator.classList.toggle("hidden", !clearVisible);
  if (clearVisible) {
    const allCovers = clearable.every(({ key }) => key === "coverPath");
    const label = clearable.length === 1
      ? (allCovers ? "Remove cover art" : "Clear value")
      : (allCovers ? "Remove selected cover art" : "Clear selected values");
    clearContextAction.querySelector("[data-label]").textContent = label;
  }
  const rows = new Set(targets.map(({ row }) => row)).size;
  removeContextAction.querySelector("[data-label]").textContent = rows === 1
    ? "Remove track from list"
    : `Remove ${rows} tracks from list`;
}
function clipboardSelectionSnapshot() {
  const bounds = selectedCellBounds();
  if (!bounds) return null;
  return {
    bounds: { ...bounds },
    tracks: [...state.tracks],
    targets: selectedTargets().map(target => ({ ...target })),
    fields: [...editable],
  };
}
// The last copied row that included its Art cell. It holds one active
// temporary-cover reference, so cleanup skips the file until the next Vauta
// copy replaces it or a paste finds the clipboard has changed.
let clipboardRowCopy = null;
function replaceClipboardRowCopy(next) {
  const previous = clipboardRowCopy;
  clipboardRowCopy = next;
  if (previous) releaseActiveTempCoverPath(previous.coverPath);
}
function rowCopyCoverTrack(bounds) {
  const track = state.tracks[bounds.firstRow];
  return track?.hasArtwork && state.selected.size > 1 && state.selected.hasCell(track.id, "coverPath") ? track : null;
}
// Returns false without writing where the clipboard has no change count. The
// row is then copied as text alone.
async function copyRowWithCover(track, text, coverOffset) {
  if (await invoke("clipboard_change_count") === null) return false;
  const path = track.coverPath || await ensureTrackCover(track);
  if (!path) throw new Error("This cover art could not be loaded.");
  if (!retainActiveTempCoverPath(path)) throw new Error("This cover art could not be kept for pasting.");
  let kept = false;
  try {
    await invoke("write_text_to_clipboard", { text });
    const changeCount = await invoke("clipboard_change_count");
    if (Number.isInteger(changeCount)) {
      replaceClipboardRowCopy({ text, changeCount, coverPath: path, coverOffset });
      kept = true;
    } else replaceClipboardRowCopy(null);
  } finally {
    if (!kept) releaseActiveTempCoverPath(path);
  }
  status("Copied selected cells and cover art.");
  return true;
}
async function copySelection(clipboardData = null) {
  if (!state.selected.size || state.editing || savingChanges || revertingSelection) return;
  const bounds = selectedCellBounds();
  if (bounds && bounds.firstRow !== bounds.lastRow) {
    status("Select cells in one row to copy.");
    return;
  }
  const onlyCover = bounds && bounds.firstRow === bounds.lastRow && bounds.firstColumn === bounds.lastColumn && editable[bounds.firstColumn] === "coverPath";
  if (onlyCover) {
    const track = state.tracks[bounds.firstRow];
    if (!track?.hasArtwork) return status("This cell has no cover art to copy.");
    if (await copyCoverToSystemClipboard(track)) replaceClipboardRowCopy(null);
    return;
  }
  const serialized = selectedText();
  if (!serialized.ok) return status(`Could not copy selected cells: ${serialized.error}`);
  const text = serialized.text;
  try {
    parseClipboardText(text);
    const coverTrack = rowCopyCoverTrack(bounds);
    // The native write lets Vauta read the change count it produced, which the
    // browser clipboard event cannot report.
    if (coverTrack && await copyRowWithCover(coverTrack, text, editable.indexOf("coverPath") - bounds.firstColumn)) return;
    if (clipboardData) clipboardData.setData("text/plain", text);
    else await invoke("write_text_to_clipboard", { text });
    replaceClipboardRowCopy(null);
    status("Copied selected cells.");
  } catch (error) {
    statusError("Could not copy selected cells.", error);
  }
}
function canHandleGridClipboard(event) {
  return document.activeElement === $("#grid-wrap") || event.target.closest?.("#grid-wrap");
}
window.addEventListener("copy", e => {
  if (!state.selected.size || state.editing || !canHandleGridClipboard(e)) return;
  e.preventDefault();
  void copySelection(e.clipboardData);
}, true);
async function installCoverImage(path, coverTracks, { reportProgress = true, successStatus = "" } = {}) {
  let installed = false;
  path = registerActiveTempCoverPath(path);
  try {
    if (!path || !coverTracks.length) return;
    const change = await prepareCoverChange(coverTracks, "replace", { reportProgress });
    if (!change) return;
    installed = updateTracks(coverTracks.map(track => ({ track, values: { coverPath: path, coverChanged: true, dirty: true } })), { undoable: change.undoable });
    if (installed === null) return;
    render();
    if (successStatus) status(successStatus);
  } finally {
    releaseActiveTempCoverPath(path, !installed);
  }
}
async function installPastedCover(path, snapshot) {
  const coverTracks = [...new Set(snapshot.targets
    .filter(({ key }) => key === "coverPath")
    .map(({ row }) => snapshot.tracks[row])
    .filter(track => track && state.tracksById.get(track.id) === track))];
  await installCoverImage(path, coverTracks, { successStatus: "Pasted cover art." });
}
function pasteText(text, snapshot) {
  const matrix = clipboardMatrix(text, snapshot.targets.map(({ key }) => key));
  const updates = pasteTrackUpdates(snapshot.tracks, snapshot.targets, snapshot.fields, snapshot.bounds, matrix)
    .filter(({ track }) => state.tracksById.get(track.id) === track);
  if (!updates.length) return status("Select text cells to paste into.");
  // null reports rejected validation; false is a valid paste with no changes.
  if (updateTracks(updates) === null) return;
  render();
  status(`Pasted cell value${updates.length === 1 ? "" : "s"}.`);
}
// Returns the copied row when the clipboard still holds exactly what Vauta
// wrote for it. A changed clipboard count means no later paste can match, so
// the copy and its cover reference are released.
async function matchingClipboardRowCopy(text) {
  const rowCopy = clipboardRowCopy;
  if (!rowCopy) return null;
  const changeCount = await invoke("clipboard_change_count");
  if (rowCopy !== clipboardRowCopy) return null;
  if (rowCopyMatchesClipboard(rowCopy, changeCount, text)) return rowCopy;
  if (Number.isInteger(changeCount) && changeCount !== rowCopy.changeCount) replaceClipboardRowCopy(null);
  return null;
}
// Applies the text and the copied cover as one patch, so one Undo restores both
// and a declined or failed cover change pastes nothing.
async function pasteTextWithRowCover(text, snapshot, rowCopy) {
  const matrix = clipboardMatrix(text, snapshot.targets.map(({ key }) => key));
  const isListed = track => state.tracksById.get(track.id) === track;
  const textUpdates = pasteTrackUpdates(snapshot.tracks, snapshot.targets, snapshot.fields, snapshot.bounds, matrix)
    .filter(({ track }) => isListed(track));
  const error = pasteValueError(textUpdates);
  if (error) return status(error);
  const coverTracks = rowCopyCoverTracks(snapshot.tracks, snapshot.targets, snapshot.fields, snapshot.bounds, matrix, rowCopy.coverOffset)
    .filter(isListed);
  if (!coverTracks.length) return pasteText(text, snapshot);
  const path = registerActiveTempCoverPath(rowCopy.coverPath);
  let installed = null;
  try {
    const change = await prepareCoverChange(coverTracks, "replace");
    if (!change) return;
    const updates = [
      ...textUpdates,
      ...coverTracks.map(track => ({ track, values: { coverPath: path, coverChanged: true, dirty: true } })),
    ].filter(({ track }) => isListed(track));
    installed = updateTracks(updates, { undoable: change.undoable });
    if (installed === null) return;
    render();
    status("Pasted cell values and cover art.");
  } finally {
    releaseActiveTempCoverPath(path, !installed);
  }
}
function readClipboardText(clipboardData) {
  return clipboardData ? clipboardData.getData("text/plain") : invoke("read_text_from_clipboard");
}
function pasteSelection(clipboardData = null) {
  if (!state.selected.size || state.editing || savingChanges || revertingSelection) return Promise.resolve();
  const snapshot = clipboardSelectionSnapshot();
  return runPendingEdit(() => pasteSelectionImpl(clipboardData, snapshot));
}
async function pasteSelectionImpl(clipboardData, snapshot) {
  if (!state.selected.size || state.editing || savingChanges || revertingSelection) return;
  if (!snapshot) return;
  const coverOnly = snapshot.fields[snapshot.bounds.firstColumn] === "coverPath"
    && snapshot.bounds.firstColumn === snapshot.bounds.lastColumn;
  try {
    if (coverOnly) {
      let rowCopy = null;
      let text = "";
      if (clipboardRowCopy) {
        try {
          // The event's text is read before the first await: the browser clears it afterwards.
          text = await readClipboardText(clipboardData);
          rowCopy = await matchingClipboardRowCopy(text);
        } catch {
          // The clipboard holds no text, so it holds an image to paste instead.
        }
      }
      // A copied row pastes from the Art cell rightward like any other paste,
      // so its text fills the cells beside the cover.
      if (rowCopy) {
        await pasteTextWithRowCover(text, snapshot, rowCopy);
        return;
      }
      status("Processing pasted artwork…");
      const path = await invoke("paste_cover_art_from_clipboard");
      await installPastedCover(path, snapshot);
      return;
    }
    const text = await readClipboardText(clipboardData);
    const rowCopy = snapshot.targets.some(({ key }) => key === "coverPath") ? await matchingClipboardRowCopy(text) : null;
    if (rowCopy) await pasteTextWithRowCover(text, snapshot, rowCopy);
    else pasteText(text, snapshot);
  } catch (error) {
    statusError(coverOnly ? "Could not paste cover art." : "Could not paste selected cells.", error);
  }
}
window.addEventListener("paste", e => {
  if (!state.selected.size || state.editing || !canHandleGridClipboard(e)) return;
  const bounds = selectedCellBounds();
  if (!bounds) return;
  const coverOnly = editable[bounds.firstColumn] === "coverPath" && bounds.firstColumn === bounds.lastColumn;
  if (!coverOnly && !e.clipboardData.types.includes("text/plain")) return;
  e.preventDefault();
  void pasteSelection(e.clipboardData);
}, true);
$("#copy-selected").onclick = () => { void copySelection(); };
$("#paste-selected").onclick = () => { void pasteSelection(); };
$("#revert-selected").onclick = () => { void revertSelection(); };
$("#clear-selection-action").onclick = clearUserSelection;
$("#undo-action").onclick = undo;
$("#redo-action").onclick = redo;
const startupOpen = installStartupOpen({
  invoke, listenWithRetry, document, window, status, statusError, addPaths, scheduleUiCallback,
  statusText: () => statusEl.textContent,
  requestClose: requestAppClose,
  maxSessionTracks: MAX_SESSION_TRACKS,
  trackLoadProgressReady: trackLoadProgressListenerReady,
  isRecoveryBlocked: () => startupRecoveryBlocked,
  setRecoveryBlocked: blocked => { startupRecoveryBlocked = blocked; },
  isFilenameRenameInProgress: () => filenameRenameInProgress,
  cancelArtworkDrag: () => artworkDropPreview.cancelDrag(),
  releaseEditorPrompts,
  elements: {
    recovery: $("#startup-recovery"), summary: $("#startup-recovery-summary"),
    directory: $("#startup-recovery-directory"), issues: $("#startup-recovery-issues"),
    retry: $("#retry-startup-recovery"), showFiles: $("#show-startup-recovery-files"),
    copyDetails: $("#copy-startup-recovery-details"), quit: $("#quit-startup-recovery"),
    closeSave: $("#close-save"), openDirectory,
  },
});
// Cancel an open artwork prompt so its pending edit settles and Save or Quit
// waiting on it can continue after recovery.
function releaseEditorPrompts() {
  if (pendingCoverConfirmation) settleCoverConfirmation(false);
  closePromptOpen = false;
  modalReturnFocus = null;
}
function artworkDropBlocked({ ignoreSaveWaiting = false } = {}) {
  return startupRecoveryBlocked || savingChanges || saveWaiting && !ignoreSaveWaiting || revertingSelection || filenameRenameInProgress;
}
installArtworkDrop({
  preview: artworkDropPreview, document, window, navigator, grid, getCurrentWindow, invoke, listenWithRetry,
  status, statusError, addPaths, runPendingEdit, isBlocked: artworkDropBlocked, getSession: () => state,
  getTrackStructureVersion: () => trackStructureVersion, previewDropTrackId: coverPreviewDropTrackId,
  registerActiveTempCoverPath, releaseActiveTempCoverPath, preserveOriginalCovers, updateTracks, render,
});
let closePromptOpen = false;
const closeModal = $("#close-modal");
async function quitApplication() {
  try {
    await invoke("quit_application");
  } catch (error) {
    statusError("Could not close Vauta.", error);
  }
}
function requestAppClose() {
  if (pendingEditOperations.size || saveWaiting) {
    closeRequestedAfterSave = true;
    status("Finishing pending edits before closing…");
    return;
  }
  if (!finishActiveEdit()) return;
  if (filenameRenameInProgress) {
    closeRequestedAfterSave = true;
    status("Finishing filename changes before closing…");
    return;
  }
  if (revertingSelection) {
    closeRequestedAfterSave = true;
    status("Finishing the revert before closing…");
    return;
  }
  if (savingChanges) {
    closeRequestedAfterSave = true;
    status("Finishing the save before closing…");
    return;
  }
  if (!state.tracks.some(track => track.dirty)) {
    void quitApplication();
    return;
  }
  if (closePromptOpen) return;
  closePromptOpen = true;
  showModal(closeModal);
}
$("#close-cancel").onclick = () => { closePromptOpen = false; hideModal(closeModal); };
$("#close-discard").onclick = () => { closePromptOpen = false; hideModal(closeModal); void quitApplication(); };
$("#close-save").onclick = async () => {
  if (savingChanges) return;
  closePromptOpen = false;
  hideModal(closeModal);
  await saveAll(null, { closeAfterSave: true });
};
// Escape always takes the choice that changes nothing, whichever button is the default.
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const cancel = !closeModal.classList.contains("hidden") ? $("#close-cancel") : !removeModal.classList.contains("hidden") ? $("#cancel-remove") : null;
  if (!cancel) return;
  event.preventDefault();
  cancel.click();
});
document.addEventListener("keydown", event => {
  if (!(event.metaKey || event.ctrlKey) || startupRecoveryBlocked) return;
  const key = event.key.toLowerCase();
  if (key === "f") {
    event.preventDefault();
    find.open({ replace: event.shiftKey });
    return;
  }
  if (event.target.closest?.("input, textarea") && ["a", "c", "v", "x", "z"].includes(key)) return;
  if (key === "r") {
    event.preventDefault();
    if (!document.querySelector(".modal:not(.hidden)") && !state.editing && !savingChanges && !revertingSelection) $("#revert-selected").click();
    return;
  }
  if (isShortcutsKey(event)) {
    // The sheet toggles; any other open dialog keeps the key.
    const otherDialog = document.querySelector(".modal:not(.hidden):not(#shortcuts-modal)");
    if (!otherDialog) {
      event.preventDefault();
      toggleShortcuts();
    }
    return;
  }
  // Undo and Redo also work in the cover preview, so a replaced cover can be taken back there.
  const previewUndo = key === "z" && coverPreviewIsTopmost();
  if (document.querySelector(".modal:not(.hidden)") && !previewUndo) return;
  if ((savingChanges || revertingSelection) && ["s", "z", "a"].includes(key)) { event.preventDefault(); return; }
  if (key === "o") { event.preventDefault(); void openMusic(); }
  if (key === "s") { event.preventDefault(); saveButton.click(); }
  if (key === "z" && !state.editing) {
    event.preventDefault();
    event.shiftKey ? redoAction.click() : undoAction.click();
    if (previewUndo) restoreCoverPreviewSelection();
  }
  if (key === "a" && !state.editing) {
    event.preventDefault();
    state.selected.selectAll(state.tracks.map(track => track.id));
    invalidateSelectionBounds();
    selectionAnchor = state.tracks.length ? { row: 0, key: editable[0] } : null;
    activeCell = selectionAnchor;
    refreshSelection();
    $("#grid-wrap").focus();
  }
});
function handleSelectionEscape(event) {
  if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
  if (startupRecoveryBlocked || nativePickerOpen || find.state.open || !findMenu.classList.contains("hidden")
    || !toolsMenu.classList.contains("hidden") || !contextMenu.classList.contains("hidden")
    || !settingsPanel.classList.contains("hidden") || document.querySelector(".modal:not(.hidden)")) return;
  // Closing a menu or Settings returns focus to its toolbar button, and that
  // ring would otherwise stay until a click. The same press also clears the
  // selection below, so Escape never spends a press on focus alone.
  const toolbarControl = event.target.closest?.("#app-toolbar button");
  if (toolbarControl) {
    event.preventDefault();
    toolbarControl.blur();
  }
  if (state.editing || saveWaiting || savingChanges || revertingSelection || !state.selected.size) return;
  if (event.target.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
  event.preventDefault();
  clearUserSelection();
}
document.addEventListener("keydown", handleSelectionEscape);
// WebKit draws the keyboard focus ring on a drop-down picked with the mouse,
// unlike native pop-up menus. Focus stays on the drop-down; the ring returns
// with the next navigation key and the mark clears when focus leaves.
function installSelectPointerFocus(target) {
  target.addEventListener("pointerdown", event => {
    const select = event.target.closest?.("select");
    if (select) select.dataset.pointerFocus = "";
  }, true);
  target.addEventListener("keydown", event => {
    if (event.metaKey || event.ctrlKey || !event.target.matches?.("select")) return;
    delete event.target.dataset.pointerFocus;
  }, true);
  target.addEventListener("focusout", event => {
    if (event.target.matches?.("select")) delete event.target.dataset.pointerFocus;
  }, true);
}
installSelectPointerFocus(document);
// Reserve Escape for editor actions even when there is no selection to clear.
// Keep this separate: preventing default before document handlers would mask
// whether an edit, menu, or dialog has already consumed the event.
function preventEscapeFullscreenExit(event) {
  if (event.key === "Escape") event.preventDefault();
}
window.addEventListener("keydown", preventEscapeFullscreenExit);
getCurrentWindow().onCloseRequested(async event => {
  event.preventDefault();
  requestAppClose();
});
void listenWithRetry("exit-requested", requestAppClose)
  .catch(error => statusError("Could not handle Quit from the app menu.", error));
void listenWithRetry("settings-requested", () => {
  if (!startupRecoveryBlocked) toggleSettingsPanel();
}).catch(error => statusError("Could not handle Settings from the app menu.", error));
void listenWithRetry("formatter-paths-request", event => {
  const requestId = event.payload?.requestId;
  if (!requestId) return;
  void invoke("provide_editor_paths", {
    requestId,
    paths: state.tracks.map(track => track.path),
  }).catch(error => console.error("Could not provide open files to Automatic Filename Formatter", error));
}).catch(error => statusError("Could not connect Automatic Filename Formatter to the editor.", error));
const filenameRenameStartedListenerReady = listenWithRetry("filename-rename-started", () => {
  filenameRenameInProgress = true;
  status("Renaming files from tags…");
  updateControls();
});
const filenameRenameFinishedListenerReady = listenWithRetry("filename-rename-finished", event => {
  const mappings = Array.isArray(event.payload?.renamed) ? event.payload.renamed : [];
  renameRemovalHistory(state.undo, state.redo, mappings);
  enforceHistoryBudget();
  const updated = applyFilenameRenameMappings(state.tracks, mappings);
  updated.forEach(trackId => {
    invalidateCells(trackId, ["filename"]);
    find.invalidateSearchText(trackId);
  });
  if (updated.length) {
    state.trackPaths = new Set(state.tracks.map(track => trackFileIdentity(track)));
    dirtyCounter.bump();
    filenameContentWidthCache.invalidate();
    selectionControlsCacheValid = false;
    find.refreshResults({ preserveViewport: true, reveal: false });
    applyColumnWidths();
  }
  filenameRenameInProgress = false;
  void startupOpen.drainDeferredOpenPaths();
  status(updated.length
    ? `Updated ${updated.length} open track${updated.length === 1 ? "" : "s"} after renaming.`
    : "Filename operation finished. Check the result in the formatter.");
  render();
  continueQueuedClose();
});
void Promise.all([filenameRenameStartedListenerReady, filenameRenameFinishedListenerReady])
  .catch(error => {
    toolsMenu.querySelector('[data-tool="filename-formatter"]').disabled = true;
    statusError("Could not connect Automatic Filename Formatter to the editor.", error);
  });

const windowChrome = createWindowChrome({ appWindow, document, platform: navigator.platform });
void windowChrome.ready.catch(error => console.error("Could not initialize window controls:", error));
installToolbarFit({ toolbar: $("#app-toolbar"), view: window, ResizeObserver, MutationObserver, getComputedStyle, fonts: document.fonts });
void installZoomControls({
  tauri, document, platform: navigator.platform, control: $("#zoom-level"),
  onChange(percent) {
    windowChrome.setZoom(percent);
    artworkDropPreview.invalidatePosition();
    cancelSelectionDrag();
    cancelColumnResize?.();
    pendingCellSelection = null;
    lastCellPointerDown = null;
    cachedViewportHeight = grid.clientHeight;
    applyColumnWidths();
    scheduleVirtualRender();
  },
  onError: presentStatusError,
}).catch(error => statusError("Zoom controls are unavailable.", error));
