import { installZoomControls } from "./zoom.js";
import { createWindowChrome } from "./window-chrome.js";
import { createArtworkDropPreview } from "./artwork-drop.js";
import { acknowledgeTrackSave, adjustableColumnNames, applyFilenameRenameMappings, applyTrackChange, artworkDropScale, artworkImagePath, authoritativeRetryTargets, centeredRowScrollTop, columnLayout, columnWidthDefaults, columnWidthMinimums, coverPathsInAction, createBoundedSearchIndex, createCellSelection, createDirtyCounter, createFieldMaskIndex, createFilenameContentWidthCache, createSessionTextBudget, createTrackChange, currentCoverKey, embeddedArtworkKey, errorDetails, errorPresentation, fieldMaskIncludes, fieldsForTagLayout, filenameForTrack, filenameStem, findMatchIndexFromAnchor, findReplaceAction, findTrackMatches, horizontalRevealScrollLeft, invalidateHistoryAction, invalidateTrackCells as markInvalidatedCells, isDarkTheme, isImeKey, isSupportedZoomPercent, maxDeferredOpenPathBytes, maxFindReplaceUndoBytes, menuFocusIndex, mergeSaveFailures, mergeSortedTracks, nextSortState, normalizeTrackNumber, originalCoversToPreserve, parseClipboardText, pasteTrackUpdates, planOriginalCoverPreservation, rebuildTrackIndexes as rebuildIndexes, recoveryWorkflowLabel, removalWarning, removeTracksForAction, renameRemovalHistory, resolveTheme, restorableRemovalEntries, restoreTracksForAction, revertTrackUpdates, revertableSelectionCount, sanitizeAdjustableColumnWidths, sanitizeTagLayout, savedValues, searchableFieldsForTagLayout, selectionBounds, selectionControlState, selectionRectangleDelta, selectionRowAtPoint, serializeSelectedText, shortcutLabel, shouldRefreshVisibleRange, shouldReplaceCellContent, tagFieldDefinitions, trackFileIdentity, trackTarget, trimHistory, unreferencedCoverPaths, visibleRowRange } from "./track-state.js";

const tauri = window.__TAURI__;
if (!tauri) throw new Error("Vauta must run inside the Tauri desktop app.");
const { invoke, convertFileSrc } = tauri.core;
const getCurrentWindow = tauri.window.getCurrentWindow;
const appWindow = getCurrentWindow();

const TAG_LAYOUT_STORAGE_KEY = "vauta-tag-layout";
function storedTagLayout() {
  try { return sanitizeTagLayout(localStorage.getItem(TAG_LAYOUT_STORAGE_KEY)); }
  catch { return "spotify"; }
}
let tagLayout = storedTagLayout();
let editable = [...fieldsForTagLayout(tagLayout)];
let searchable = [...searchableFieldsForTagLayout(tagLayout)];
const state = { tracks: [], trackPaths: new Set(), tracksById: new Map(), rowsByTrackId: new Map(), selected: createCellSelection(editable), editing: null, sort: { column: null, direction: 0 }, undo: [], redo: [], nextTrackId: 0, nextOriginalIndex: 0, loadingJobs: new Map() };
const findState = {
  open: false,
  replaceOpen: false,
  query: "",
  replacement: "",
  field: "all",
  caseSensitive: false,
  matches: [],
  matchMasks: new Map(),
  currentIndex: -1,
  anchor: null,
  resultsDirty: false,
  findHighlightsDirty: false,
};
// Folded searchable text per track, reused across Find/Replace scans. Bounded
// by bytes and invalidated on every searchable field change.
const findSearchIndex = createBoundedSearchIndex();
const sessionTextBudget = createSessionTextBudget();
const originalCoverLoadPromises = new Map();
const coverPreviewLoadPromises = new Map();
const coverLoadQueue = [];
let activeCoverLoads = 0;
const ownedTempCoverPaths = new Set();
const activeTempCoverPaths = new Map();
const pendingTempCoverCleanup = new Set();
const failedTempCoverCleanup = new Map();
const inFlightTempCoverCleanup = new Set();
let tempCoverCleanupScheduled = false;
let tempCoverCleanupRunning = false;
const MAX_CONCURRENT_COVER_LOADS = 4;
const MAX_PENDING_COVER_LOADS = 128;
const MAX_CONCURRENT_ORIGINAL_COVER_REQUESTS = 4;
const MAX_SESSION_TRACKS = 50_000;
const TEMP_COVER_CLEANUP_DELAY_MS = 100;
const MAX_TEMP_COVER_CLEANUP_ATTEMPTS = 3;
const MAX_TEMP_COVER_CLEANUP_PATHS = 512;
const MAX_FAILED_TEMP_COVER_CLEANUP = 256;
let tempCoverCleanupFailureReported = false;
const CANCELLED_COVER_LOAD = Symbol("cancelled-cover-load");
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
let filenameRenameInProgress = false;
let startupRecoveryBlocked = true;
let startupRecoveryPresented = false;
let editorStartupActivated = false;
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
let contextCell = null;
let contextMenuReturnFocus = null;
const $ = (selector) => document.querySelector(selector);
const toolsMenuAction = $("#tools-menu-action");
const toolsMenu = $("#tools-menu");
const findMenuAction = $("#find-menu-action");
const findMenu = $("#find-menu");
const selectionCount = $("#selection-count");
const settingsAction = $("#settings-action");
const settingsPanel = $("#settings-panel");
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
const artworkDropPreview = createArtworkDropPreview({
  schedule: scheduleUiCallback,
  cancel: cancelUiCallback,
  blocked: artworkDropBlocked,
  targetAtPoint: position => document.querySelector(".modal:not(.hidden)") ? null : artworkDropTarget(position),
  resolvePosition: position => resolveArtworkDragCoordinates(position),
});
const contextMenu = $("#cell-context-menu");
const gridSymbols = new Map([...$("#grid-symbols").content.children].map(symbol => [symbol.dataset.symbol, symbol]));
const gridSymbol = name => gridSymbols.get(name).cloneNode(true);
const findBar = $("#find-bar");
const startupRecovery = $("#startup-recovery");
const startupRecoverySummary = $("#startup-recovery-summary");
const startupRecoveryDirectory = $("#startup-recovery-directory");
const startupRecoveryIssues = $("#startup-recovery-issues");
const retryStartupRecovery = $("#retry-startup-recovery");
const showStartupRecoveryFiles = $("#show-startup-recovery-files");
const copyStartupRecoveryDetails = $("#copy-startup-recovery-details");
const quitStartupRecovery = $("#quit-startup-recovery");
const findQuery = $("#find-query");
const findResults = $("#find-results");
const findPrevious = $("#find-previous");
const findNext = $("#find-next");
const findField = $("#find-field");
const findMatchCase = $("#find-match-case");
const replaceQuery = $("#replace-query");
const replaceCurrent = $("#replace-current");
const replaceAll = $("#replace-all");
const replaceUndoModal = $("#replace-undo-modal");
const coverUndoModal = $("#cover-undo-modal");
let findReturnFocus = null;
let pendingReplacement = null;
let pendingCoverConfirmation = null;
const previewContextAction = contextMenu.querySelector('[data-action="preview"]');
const extractCoverContextAction = contextMenu.querySelector('[data-action="extract-cover"]');
const copyContextAction = contextMenu.querySelector('[data-action="copy"]');
const pasteContextAction = contextMenu.querySelector('[data-action="paste"]');
const revertContextAction = contextMenu.querySelector('[data-action="revert"]');
const clearContextAction = contextMenu.querySelector('[data-action="clear"]');
const removeContextAction = contextMenu.querySelector('[data-action="remove"]');
const clearContextSeparator = contextMenu.querySelector('[data-section="clear"]');
const ROW_HEIGHT = 44;
const HEADER_HEIGHT = 36;
const SELECTION_DRAG_THRESHOLD = 3;
const MIN_ROW_OVERSCAN = 24;
const VIEWPORT_OVERSCAN_MULTIPLIER = 3;
const status = (text) => {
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
      };
      const label = labels[eventName] || "app";
      throw new Error(`Could not receive ${label} updates: ${errorDetails(error || firstError)}`);
    }
  }
}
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
    (focusable.find(element => element.hasAttribute("data-initial-focus")) || focusable[0])?.focus();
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
const filenameContentWidthCache = createFilenameContentWidthCache(stem => {
  if (!measureCanvas) {
    measureCanvas = document.createElement("canvas");
    measureContext = measureCanvas.getContext("2d");
    measureContext.font = cellFont;
  }
  return measureContext.measureText(stem).width;
});
function measureFilenameContentWidth() { return filenameContentWidthCache.widthOf(state.tracks); }

function applyColumnWidths() {
  const contentWidth = measureFilenameContentWidth();
  const layout = columnLayout({ adjustableWidths: adjustableColumnWidths, availableWidth: grid.clientWidth, fields: editable, filenameContentWidth: contentWidth });
  columnElements.forEach((element, column) => { element.style.width = `${layout.widths[column]}px`; });
  table.style.width = `${layout.tableWidth}px`;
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
    header.append(handle);
    columnResizers.set(column, handle);
    handle.addEventListener("keydown", event => {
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
    button.append(label, indicator);
    button.addEventListener("click", event => {
      sortTracks(definition.column);
      event.currentTarget.focus();
    });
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
  refreshFindResults({ preserveViewport: true, reveal: false });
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
function queueTempCoverCleanup(paths) {
  for (const path of paths) {
    if (ownedTempCoverPaths.has(path)) pendingTempCoverCleanup.add(path);
  }
  if (tempCoverCleanupScheduled || tempCoverCleanupRunning || !pendingTempCoverCleanup.size) return;
  tempCoverCleanupScheduled = true;
  setTimeout(runTempCoverCleanup, TEMP_COVER_CLEANUP_DELAY_MS);
}
async function runTempCoverCleanup() {
  tempCoverCleanupScheduled = false;
  if (tempCoverCleanupRunning) return;
  tempCoverCleanupRunning = true;
  const candidates = new Set([...failedTempCoverCleanup.keys(), ...pendingTempCoverCleanup]);
  pendingTempCoverCleanup.clear();
  const ownedCandidates = [...candidates].filter(path => ownedTempCoverPaths.has(path));
  ownedCandidates.slice(MAX_TEMP_COVER_CLEANUP_PATHS).forEach(path => pendingTempCoverCleanup.add(path));
  const unused = [...unreferencedCoverPaths(ownedCandidates.slice(0, MAX_TEMP_COVER_CLEANUP_PATHS), state.tracks, state.undo, state.redo, activeTempCoverPaths.keys())];
  try {
    if (unused.length) {
      unused.forEach(path => inFlightTempCoverCleanup.add(path));
      await invoke("remove_temp_cover_images", { paths: unused });
      unused.forEach(path => {
        ownedTempCoverPaths.delete(path);
        failedTempCoverCleanup.delete(path);
      });
    }
  } catch (error) {
    for (const path of unused) {
      const attempts = (failedTempCoverCleanup.get(path) || 0) + 1;
      if (attempts < MAX_TEMP_COVER_CLEANUP_ATTEMPTS
          && failedTempCoverCleanup.size < MAX_FAILED_TEMP_COVER_CLEANUP) {
        failedTempCoverCleanup.set(path, attempts);
      } else {
        failedTempCoverCleanup.delete(path);
        if (!tempCoverCleanupFailureReported) {
          tempCoverCleanupFailureReported = true;
          status("Some temporary artwork could not be removed. Vauta will retry cleanup on a later launch.");
        }
      }
    }
    console.error("Could not remove temporary cover art", error);
  } finally {
    unused.forEach(path => inFlightTempCoverCleanup.delete(path));
    tempCoverCleanupRunning = false;
    if (pendingTempCoverCleanup.size) {
      tempCoverCleanupScheduled = true;
      setTimeout(runTempCoverCleanup, TEMP_COVER_CLEANUP_DELAY_MS);
    }
  }
}
function registerActiveTempCoverPath(path) {
  if (typeof path !== "string" || !path) return path;
  ownedTempCoverPaths.add(path);
  activeTempCoverPaths.set(path, (activeTempCoverPaths.get(path) || 0) + 1);
  return path;
}
function retainActiveTempCoverPath(path) {
  if (!ownedTempCoverPaths.has(path)) return false;
  activeTempCoverPaths.set(path, (activeTempCoverPaths.get(path) || 0) + 1);
  return true;
}
function releaseActiveTempCoverPath(path, mayBeUnused = true) {
  const references = activeTempCoverPaths.get(path);
  if (!references) return;
  if (references === 1) activeTempCoverPaths.delete(path);
  else activeTempCoverPaths.set(path, references - 1);
  if (mayBeUnused) queueTempCoverCleanup([path]);
}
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
      if (changedKeys.some(key => tagFieldDefinitions[key]?.searchable)) findSearchIndex.delete(change.id);
    });
  }
  if (action.type === "remove") {
    if (forward) {
      state.tracks = removeTracksForAction(state.tracks, action.restoredIds ? action.removed.filter(item => action.restoredIds.has(item.track.id)) : action.removed);
      action.removed.forEach(({ track }) => findSearchIndex.delete(track.id));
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
  if (touchesSearchableFields) refreshFindResults({ preserveViewport: true, reveal: false });
  dirtyCounter.bump();
  selectionControlsCacheValid = false;
  return true;
}
function stopEditing() {
  if (state.editing) invalidateCells(state.editing.trackId, [state.editing.key]);
  state.editing = null;
}
// Returns null for invalid input, false for an unchanged edit, and true for a recorded edit.
// With { undoable: false } the change is applied without a history entry and
// both stacks are cleared, as for an over-budget Replace all.
function updateTracks(updates, { undoable = true } = {}) {
  // History stores only user-editable values. Derived save state must be
  // recalculated against the latest savedValues when an action is replayed.
  const normalizedUpdates = [];
  for (const update of updates) {
    if (!update) continue;
    const values = { ...update.values };
    if (Object.hasOwn(values, "trackNumber")) {
      const normalized = normalizeTrackNumber(values.trackNumber);
      if (!normalized.valid) { status(normalized.error); return null; }
      values.trackNumber = normalized.value;
    }
    normalizedUpdates.push({ ...update, values });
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
  return true;
}
function cancelQueuedCoverLoad(index) {
  const [task] = coverLoadQueue.splice(index, 1);
  task?.resolve(CANCELLED_COVER_LOAD);
}
function cancelStaleCoverPreviewLoads(range) {
  const retainedTrackIds = new Set(state.tracks.slice(range.start, range.end).map(track => track.id));
  for (let index = coverLoadQueue.length - 1; index >= 0; index--) {
    const task = coverLoadQueue[index];
    if (!task.priority && task.trackId !== null && !retainedTrackIds.has(task.trackId)) cancelQueuedCoverLoad(index);
  }
}
function cancelQueuedCoverPreviewForTrack(trackId) {
  for (let index = coverLoadQueue.length - 1; index >= 0; index--) {
    const task = coverLoadQueue[index];
    if (!task.priority && task.trackId === trackId) cancelQueuedCoverLoad(index);
  }
}
function runCoverLoadQueue() {
  while (activeCoverLoads < MAX_CONCURRENT_COVER_LOADS && coverLoadQueue.length) {
    const task = coverLoadQueue.shift();
    activeCoverLoads += 1;
    invoke(task.command, { path: task.path })
      .then(task.resolve, task.reject)
      .finally(() => { activeCoverLoads -= 1; runCoverLoadQueue(); });
  }
}
function queueCoverLoad(command, path, { priority = false, trackId = null } = {}) {
  return new Promise((resolve, reject) => {
    if (coverLoadQueue.length >= MAX_PENDING_COVER_LOADS) {
      if (!priority) { resolve(CANCELLED_COVER_LOAD); return; }
      let previewIndex = -1;
      for (let index = coverLoadQueue.length - 1; index >= 0; index--) {
        if (!coverLoadQueue[index].priority) { previewIndex = index; break; }
      }
      if (previewIndex >= 0) cancelQueuedCoverLoad(previewIndex);
      else { reject(new Error("Too many artwork operations are queued. Wait and try again.")); return; }
    }
    const task = { command, path, priority, trackId, resolve, reject };
    if (priority) {
      const firstPreview = coverLoadQueue.findIndex(candidate => !candidate.priority);
      coverLoadQueue.splice(firstPreview < 0 ? coverLoadQueue.length : firstPreview, 0, task);
    } else coverLoadQueue.push(task);
    runCoverLoadQueue();
  });
}
function ensureTrackCover(track) {
  if (track.coverPath) return Promise.resolve(track.coverPath);
  if (!track.hasArtwork || currentCoverKey(track) !== embeddedArtworkKey) return Promise.resolve(null);
  const existing = originalCoverLoadPromises.get(track.id);
  if (existing) return existing;
  cancelQueuedCoverPreviewForTrack(track.id);
  const revision = track.sourceRevision;
  const sourcePath = track.path;
  const promise = queueCoverLoad("load_track_cover", track.path, { priority: true }).then(loadedPath => {
    const path = registerActiveTempCoverPath(loadedPath);
    let installed = false;
    try {
      const current = state.tracksById.get(track.id);
      if (current !== track || track.sourceRevision !== revision || track.path !== sourcePath || currentCoverKey(track) !== embeddedArtworkKey) return null;
      if (!path) return null;
      track.coverPath = path;
      installed = true;
      if (track.coverPreviewState === "error") {
        invalidateCells(track.id, ["coverPath"]);
        scheduleVirtualRender();
      }
      return path;
    } finally {
      releaseActiveTempCoverPath(path, !installed);
    }
  }).catch(error => {
    console.error(`Could not load artwork for ${track.filename}`, error);
    return null;
  }).finally(() => { if (originalCoverLoadPromises.get(track.id) === promise) originalCoverLoadPromises.delete(track.id); });
  originalCoverLoadPromises.set(track.id, promise);
  return promise;
}
function ensureTrackCoverPreview(track) {
  if (track.coverPreviewPath) return Promise.resolve(track.coverPreviewPath);
  if (!track.hasArtwork || currentCoverKey(track) !== embeddedArtworkKey || track.coverPreviewState === "error") return Promise.resolve(null);
  const existing = coverPreviewLoadPromises.get(track.id);
  if (existing) return existing;
  track.coverPreviewState = "loading";
  invalidateCells(track.id, ["coverPath"]);
  const revision = track.sourceRevision;
  const sourcePath = track.path;
  const promise = queueCoverLoad("load_track_cover_preview", track.path, { trackId: track.id }).then(path => {
    const current = state.tracksById.get(track.id);
    if (current !== track || track.sourceRevision !== revision || track.path !== sourcePath || currentCoverKey(track) !== embeddedArtworkKey) return null;
    if (path === CANCELLED_COVER_LOAD) {
      track.coverPreviewState = "idle";
      invalidateCells(track.id, ["coverPath"]);
      return null;
    }
    if (!path) {
      track.coverPreviewState = "error";
      invalidateCells(track.id, ["coverPath"]);
      scheduleVirtualRender();
      return null;
    }
    track.coverPreviewPath = path;
    track.coverPreviewState = "loaded";
    invalidateCells(track.id, ["coverPath"]);
    scheduleVirtualRender();
    return path;
  }).catch(error => {
    if (state.tracksById.get(track.id) === track && track.sourceRevision === revision && track.path === sourcePath && currentCoverKey(track) === embeddedArtworkKey) {
      track.coverPreviewState = "error";
      invalidateCells(track.id, ["coverPath"]);
      scheduleVirtualRender();
    }
    console.error(`Could not load artwork preview for ${track.filename}`, error);
    return null;
  }).finally(() => { if (coverPreviewLoadPromises.get(track.id) === promise) coverPreviewLoadPromises.delete(track.id); });
  coverPreviewLoadPromises.set(track.id, promise);
  return promise;
}
async function preserveOriginalCovers(tracks, { onProgress = null } = {}) {
  const originals = originalCoversToPreserve(tracks);
  if (!originals.length) return;
  const paths = new Array(originals.length);
  let next = 0;
  let finished = 0;
  onProgress?.(0, originals.length);
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_ORIGINAL_COVER_REQUESTS, originals.length) }, async () => {
    while (next < originals.length) {
      const index = next++;
      paths[index] = await ensureTrackCover(originals[index]);
      finished += 1;
      onProgress?.(finished, originals.length);
    }
  });
  await Promise.all(workers);
  if (paths.some(path => !path)) throw new Error("The original cover art could not be loaded, so it was left unchanged.");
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
async function loadSavedCoverPaths(tracks) {
  const paths = new Map();
  const activePaths = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_ORIGINAL_COVER_REQUESTS, tracks.length) }, async () => {
    while (next < tracks.length) {
      const track = tracks[next++];
      const path = registerActiveTempCoverPath(await queueCoverLoad("load_track_cover", track.path, { priority: true }));
      if (!path) throw new Error(`The saved cover art for ${track.filename} could not be loaded.`);
      activePaths.push(path);
      paths.set(track.id, path);
    }
  });
  const results = await Promise.allSettled(workers);
  const failed = results.find(result => result.status === "rejected");
  if (failed) {
    activePaths.forEach(path => releaseActiveTempCoverPath(path));
    throw failed.reason;
  }
  return { paths, activePaths };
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
function historyActionTouchesDeletingCover(action) {
  return action && [...coverPathsInAction(action)].some(path => inFlightTempCoverCleanup.has(path));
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
  openDirectory.disabled = filenameRenameInProgress;
  openMusicEmpty.disabled = filenameRenameInProgress;
  pickFilesEmpty.disabled = filenameRenameInProgress;
  pickFoldersEmpty.disabled = filenameRenameInProgress;
  updateHistoryControls();
  updateSelectionControls();
  updateFindControls();
  const changedTracks = dirtyCounter.countOf(state.tracks);
  void syncDocumentEdited(changedTracks > 0);
  saveLabel.textContent = "Save all";
  saveButton.setAttribute("aria-label", "Save all");
  saveButton.classList.toggle("has-unsaved-changes", changedTracks > 0);
  dirtyCount.textContent = `${changedTracks} unsaved track${changedTracks === 1 ? "" : "s"}`;
  dirtyCount.classList.toggle("hidden", changedTracks === 0);
  trackCount.textContent = `${state.tracks.length} track${state.tracks.length === 1 ? "" : "s"}`;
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
  if (findState.open) {
    const findId = `${track.id}:${key}`;
    if (fieldMaskIncludes(findState.matchMasks, track.id, key, searchable)) cell.classList.add("find-match");
    if (currentFindMatchId() === findId) {
      cell.classList.add("find-current");
      cell.setAttribute("aria-current", "true");
    } else cell.removeAttribute("aria-current");
  }
  const embeddedCover = currentCoverKey(track) === embeddedArtworkKey;
  const displayCoverPath = embeddedCover ? (track.coverPreviewPath || track.coverPath) : track.coverPath;
  const value = key === "coverPath" ? `${currentCoverKey(track)}|${displayCoverPath || ""}|${track.coverPreviewState || "none"}` : displayValue(track, key);
  const hasEditor = cell.firstElementChild?.matches("input") === true;
  const isActiveEditor = state.editing?.trackId === track.id && state.editing.key === key;
  if (!shouldReplaceCellContent(cell.dataset.value, value, hasEditor, isActiveEditor)) return;
  cell.dataset.value = value;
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
  } else cell.textContent = value;
}
function updateTrackRow(rowElement, track, row, fields = null) {
  rowElement.dataset.trackId = track.id;
  rowElement.dataset.row = row;
  rowElement.setAttribute("aria-rowindex", String(row + 2));
  if (track.tagError) { rowElement.classList.add("load-error"); rowElement.title = `Unreadable metadata: ${track.tagError}`; }
  else { rowElement.classList.remove("load-error"); rowElement.removeAttribute("title"); }
  const rowNumber = rowElement.cells[0];
  rowNumber.className = "row-number";
  if (track.tagError) {
    // The symbol replaces the number, so the label keeps the row's position readable.
    if (!rowNumber.firstElementChild) rowNumber.replaceChildren(gridSymbol("warning"));
    rowNumber.setAttribute("aria-label", `Row ${row + 1}, unreadable metadata`);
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
  return Math.ceil(Math.max(ROW_HEIGHT, viewportHeight() - HEADER_HEIGHT) / ROW_HEIGHT);
}
function currentVisibleRange(overscan = 0) {
  return visibleRowRange(state.tracks.length, grid.scrollTop, viewportHeight(), ROW_HEIGHT, HEADER_HEIGHT, overscan);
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
  setSpacerHeight(topSpacer, range.start * ROW_HEIGHT);
  for (let row = range.start; row < range.end; row++) {
    const track = state.tracks[row];
    const rowElement = renderedRowsByTrackId.get(track.id) || createTrackRow();
    updateTrackRow(rowElement, track, row);
    nextRowsByIndex.set(row, rowElement);
    nextRowsByTrackId.set(track.id, rowElement);
    desiredRows.push(rowElement);
  }
  setSpacerHeight(bottomSpacer, (state.tracks.length - range.end) * ROW_HEIGHT);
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
    const input = body.querySelector("td.cell input");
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
  if (findState.findHighlightsDirty) refreshFindHighlights();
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
  const contentHeight = Math.max(ROW_HEIGHT, viewportHeight() - HEADER_HEIGHT);
  const rowTop = row * ROW_HEIGHT;
  const rowBottom = rowTop + ROW_HEIGHT;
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
  const nextScrollLeft = horizontalRevealScrollLeft(header.offsetLeft, header.offsetWidth, grid.scrollLeft, grid.clientWidth);
  if (nextScrollLeft === grid.scrollLeft) return false;
  grid.scrollLeft = nextScrollLeft;
  return true;
}
function centerRow(row) {
  const contentHeight = Math.max(ROW_HEIGHT, viewportHeight() - HEADER_HEIGHT);
  const nextScrollTop = centeredRowScrollTop(state.tracks.length, row, contentHeight, ROW_HEIGHT);
  if (nextScrollTop === grid.scrollTop) return false;
  grid.scrollTop = nextScrollTop;
  return true;
}
function findMatchId(match) {
  return match ? `${match.trackId}:${match.key}` : null;
}
function currentFindMatch() {
  return findState.matches[findState.currentIndex] || null;
}
function currentFindMatchId() {
  return findMatchId(currentFindMatch());
}
function updateFindControls() {
  const hasMatches = findState.matches.length > 0;
  findPrevious.disabled = !hasMatches;
  findNext.disabled = !hasMatches;
  replaceCurrent.disabled = savingChanges || revertingSelection || findState.currentIndex < 0;
  replaceAll.disabled = savingChanges || revertingSelection || !hasMatches;
  replaceAll.querySelector("span").textContent = hasMatches ? `Replace all (${findState.matches.length})` : "Replace all";
  if (!findState.query) findResults.textContent = "";
  else if (!hasMatches) findResults.textContent = "No matching fields";
  else if (findState.currentIndex < 0) findResults.textContent = `${findState.matches.length} matching field${findState.matches.length === 1 ? "" : "s"}`;
  else findResults.textContent = `${findState.currentIndex + 1} of ${findState.matches.length}`;
}
function refreshFindHighlights(clear = false) {
  // While Find is closed no highlight classes exist; closeFind performs the
  // single clearing pass, so closed-state renders can skip the traversal.
  if (!findState.open && !clear) return;
  findState.findHighlightsDirty = false;
  const currentId = findState.open ? currentFindMatchId() : null;
  renderedRowsByTrackId.forEach((rowElement, trackId) => {
    editable.forEach((key, column) => {
      const cell = rowElement.cells[column + 1];
      if (!cell) return;
      const id = `${trackId}:${key}`;
      const matching = findState.open && fieldMaskIncludes(findState.matchMasks, trackId, key, searchable);
      const current = matching && id === currentId;
      cell.classList.toggle("find-match", matching);
      cell.classList.toggle("find-current", current);
      if (current) cell.setAttribute("aria-current", "true");
      else cell.removeAttribute("aria-current");
    });
  });
}
function positionCurrentFindMatch() {
  const match = currentFindMatch();
  const target = match ? targetForTrackId(match.trackId, match.key) : null;
  return target ? centerRow(target.row) : false;
}
function revealCurrentFindMatch() {
  if (positionCurrentFindMatch()) render();
  else refreshFindHighlights();
}
function setCurrentFindMatch(index) {
  findState.currentIndex = index;
  findState.findHighlightsDirty = true;
  const match = currentFindMatch();
  if (match) findState.anchor = { ...match };
}
function refreshFindResults({ preserveViewport = false, reveal = findState.open } = {}) {
  findState.findHighlightsDirty = true;
  if (!findState.query) {
    findState.matches = [];
    findState.matchMasks = new Map();
    findState.currentIndex = -1;
    findState.anchor = null;
    findState.resultsDirty = false;
    updateFindControls();
    refreshFindHighlights();
    return;
  }
  // While Find is closed no results are visible and the membership index is
  // rebuilt on open, so defer the full scan until the surface is opened again.
  if (!findState.open) {
    findState.resultsDirty = true;
    return;
  }
  const previousAnchor = currentFindMatch() || findState.anchor;
  const previousIndex = findState.currentIndex;
  findState.matches = findTrackMatches(state.tracks, findState.query, {
    caseSensitive: findState.caseSensitive,
    field: findState.field,
    searchableFields: searchable,
  }, findSearchIndex);
  findState.resultsDirty = false;
  findState.matchMasks = createFieldMaskIndex(findState.matches, searchable);
  const previousId = findMatchId(previousAnchor);
  const preservedIndex = previousId
    ? findState.matches.findIndex(match => findMatchId(match) === previousId)
    : -1;
  if (preservedIndex >= 0) setCurrentFindMatch(preservedIndex);
  else if (preserveViewport) {
    findState.currentIndex = -1;
    findState.anchor = previousAnchor ? { ...previousAnchor } : null;
  } else setCurrentFindMatch(Math.min(Math.max(previousIndex, 0), findState.matches.length - 1));
  updateFindControls();
  if (reveal && findState.currentIndex >= 0) revealCurrentFindMatch();
  else {
    if (!preserveViewport && findState.open && findState.currentIndex >= 0) positionCurrentFindMatch();
    refreshFindHighlights();
  }
}
function moveFindMatch(offset) {
  if (!findState.matches.length) return;
  const nextIndex = findState.currentIndex >= 0
    ? (findState.currentIndex + offset + findState.matches.length) % findState.matches.length
    : findMatchIndexFromAnchor(findState.matches, findState.anchor, state.rowsByTrackId, offset, searchable);
  setCurrentFindMatch(nextIndex);
  updateFindControls();
  revealCurrentFindMatch();
  const match = currentFindMatch();
  if (match) revealColumn(editable.indexOf(match.key));
}
function setReplaceOpen(open, { focus = false } = {}) {
  findState.replaceOpen = open;
  if (!open) {
    findState.replacement = "";
    replaceQuery.value = "";
  }
  document.body.classList.toggle("find-replace-open", open);
  $("#replace-row").classList.toggle("hidden", !open);
  $("#toggle-replace").setAttribute("aria-expanded", String(open));
  findBar.setAttribute("aria-label", open ? "Find and replace tracks" : "Find tracks");
  if (focus) (open ? replaceQuery : findQuery).focus();
  render();
}
function openFind({ replace = false, returnFocus = null } = {}) {
  if (document.querySelector(".modal:not(.hidden)")) return;
  closeFindMenu();
  if (!findState.open) {
    findReturnFocus = returnFocus || document.activeElement;
    findState.open = true;
    findState.findHighlightsDirty = true;
    if (findState.resultsDirty) refreshFindResults({ preserveViewport: true, reveal: false });
    document.body.classList.add("find-open");
    findBar.classList.remove("hidden");
    $("#find-action").setAttribute("aria-expanded", "true");
    render();
  }
  setReplaceOpen(replace);
  const focusTarget = replace && findState.query ? replaceQuery : findQuery;
  focusTarget.focus();
  focusTarget.select();
}
function closeFind() {
  if (!findState.open) return;
  findState.open = false;
  findState.replaceOpen = false;
  findState.replacement = "";
  replaceQuery.value = "";
  document.body.classList.remove("find-open");
  document.body.classList.remove("find-replace-open");
  $("#replace-row").classList.add("hidden");
  $("#toggle-replace").setAttribute("aria-expanded", "false");
  findBar.setAttribute("aria-label", "Find tracks");
  findBar.classList.add("hidden");
  $("#find-action").setAttribute("aria-expanded", "false");
  refreshFindHighlights(true);
  render();
  const returnFocus = findReturnFocus;
  findReturnFocus = null;
  if (returnFocus?.isConnected) returnFocus.focus();
  else if (state.tracks.length) grid.focus();
  else $("#find-action").focus();
}
// Wires Arrow, Home, End, and Escape for a menu. With a trigger, ArrowDown and
// ArrowUp on it open the menu and focus the first or last item. With
// closeOnTab, Tab closes the menu instead of moving focus to the next control.
function installMenuKeyboard(menu, { items, close, trigger = null, open = null, closeOnTab = false }) {
  menu.addEventListener("keydown", event => {
    if (event.key === "Escape" || (closeOnTab && event.key === "Tab")) {
      event.preventDefault();
      close();
      return;
    }
    const list = items();
    const next = menuFocusIndex(event.key, list.indexOf(document.activeElement), list.length);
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
const enabledMenuItems = menu => () => [...menu.querySelectorAll('[role="menuitem"]:not(.hidden):not([disabled])')];
function closeFindMenu({ returnFocus = false } = {}) {
  if (findMenu.classList.contains("hidden")) return;
  findMenu.classList.add("hidden");
  findMenuAction.setAttribute("aria-expanded", "false");
  if (returnFocus) findMenuAction.focus();
}
function openFindMenu() {
  if (document.querySelector(".modal:not(.hidden)")) return;
  closeToolsMenu();
  findMenu.classList.remove("hidden");
  findMenuAction.setAttribute("aria-expanded", "true");
}
function toggleFindMenu() {
  if (findMenu.classList.contains("hidden")) openFindMenu();
  else closeFindMenu({ returnFocus: true });
}
$("#find-action").onclick = () => {
  if (document.querySelector(".modal:not(.hidden)")) return;
  closeFindMenu();
  if (findState.open) closeFind();
  else openFind();
};
findMenuAction.onclick = event => {
  event.stopPropagation();
  toggleFindMenu();
};
installMenuKeyboard(findMenu, {
  items: enabledMenuItems(findMenu),
  close: () => closeFindMenu({ returnFocus: true }),
  trigger: findMenuAction,
  open: openFindMenu,
});
findMenu.addEventListener("focusout", () => {
  requestAnimationFrame(() => {
    if (!document.activeElement?.closest(".find-toolbar")) closeFindMenu();
  });
});
findMenu.querySelector('[data-find-mode="find"]').onclick = () => {
  openFind({ returnFocus: findMenuAction });
};
findMenu.querySelector('[data-find-mode="replace"]').onclick = () => {
  openFind({ replace: true, returnFocus: findMenuAction });
};
document.addEventListener("pointerdown", event => {
  if (!event.target.closest(".find-toolbar")) closeFindMenu();
});
function closeToolsMenu({ returnFocus = false } = {}) {
  if (toolsMenu.classList.contains("hidden")) return;
  toolsMenu.classList.add("hidden");
  toolsMenuAction.setAttribute("aria-expanded", "false");
  if (returnFocus) toolsMenuAction.focus();
}
function openToolsMenu() {
  if (document.querySelector(".modal:not(.hidden)")) return;
  closeFindMenu();
  toolsMenu.classList.remove("hidden");
  toolsMenuAction.setAttribute("aria-expanded", "true");
}
toolsMenuAction.onclick = event => {
  event.stopPropagation();
  if (toolsMenu.classList.contains("hidden")) openToolsMenu();
  else closeToolsMenu({ returnFocus: true });
};
installMenuKeyboard(toolsMenu, {
  items: enabledMenuItems(toolsMenu),
  close: () => closeToolsMenu({ returnFocus: true }),
  trigger: toolsMenuAction,
  open: openToolsMenu,
});
toolsMenu.addEventListener("focusout", () => {
  requestAnimationFrame(() => {
    if (!document.activeElement?.closest(".tools-toolbar")) closeToolsMenu();
  });
});
toolsMenu.querySelector('[data-tool="filename-formatter"]').onclick = async () => {
  closeToolsMenu();
  try {
    await invoke("open_filename_formatter");
  } catch (error) {
    statusError("Could not open Automatic Filename Formatter.", error);
  }
};
document.addEventListener("pointerdown", event => {
  if (!event.target.closest(".tools-toolbar")) closeToolsMenu();
});
function rebuildFindFieldOptions() {
  const selected = searchable.includes(findState.field) ? findState.field : "all";
  findField.replaceChildren(
    Object.assign(document.createElement("option"), { value: "all", textContent: "All fields" }),
    ...searchable.map(field => Object.assign(document.createElement("option"), {
      value: field,
      textContent: tagFieldDefinitions[field].label,
    })),
  );
  findState.field = selected;
  findField.value = selected;
}
function applyTagLayout(nextLayout, { persist = false, force = false } = {}) {
  const next = sanitizeTagLayout(nextLayout);
  if (state.editing && !finishActiveEdit()) {
    tagLayoutControl.value = tagLayout;
    return;
  }
  if (!force && next === tagLayout) {
    if (persist) {
      try { localStorage.setItem(TAG_LAYOUT_STORAGE_KEY, tagLayout); }
      catch (error) { console.warn("Could not save the tag layout setting", error); }
    }
    return;
  }
  const selectedCellsBefore = [...state.selected.cellEntries()];
  tagLayout = next;
  editable = [...fieldsForTagLayout(tagLayout)];
  searchable = [...searchableFieldsForTagLayout(tagLayout)];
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
  if (!searchable.includes(findState.field)) {
    findState.field = "all";
    if (findState.anchor && !searchable.includes(findState.anchor.key)) findState.anchor = null;
  }
  tagLayoutControl.value = tagLayout;
  rebuildFindFieldOptions();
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
  refreshFindResults({ preserveViewport: true, reveal: false });
  if (persist) {
    try { localStorage.setItem(TAG_LAYOUT_STORAGE_KEY, tagLayout); }
    catch (error) { console.warn("Could not save the tag layout setting", error); }
  }
  render();
}
tagLayoutControl.addEventListener("change", event => applyTagLayout(event.target.value, { persist: true }));
tagLayoutControl.value = tagLayout;
rebuildFindFieldOptions();
function closeSettingsPanel({ returnFocus = false } = {}) {
  if (settingsPanel.classList.contains("hidden")) return;
  settingsPanel.classList.add("hidden");
  settingsAction.setAttribute("aria-expanded", "false");
  if (returnFocus) settingsAction.focus();
}
function openSettingsPanel() {
  if (document.querySelector(".modal:not(.hidden)")) return;
  closeFindMenu();
  closeToolsMenu();
  settingsPanel.classList.remove("hidden");
  settingsAction.setAttribute("aria-expanded", "true");
  requestAnimationFrame(() => {
    const selected = darkMode.querySelector("input:checked") ?? darkMode.querySelector("input");
    selected?.focus();
  });
}
settingsAction.onclick = event => {
  event.stopPropagation();
  if (settingsPanel.classList.contains("hidden")) openSettingsPanel();
  else closeSettingsPanel({ returnFocus: true });
};
$("#close-settings").onclick = () => closeSettingsPanel({ returnFocus: true });
settingsPanel.addEventListener("focusout", event => {
  const nextFocus = event.relatedTarget;
  if (nextFocus && !settingsPanel.contains(nextFocus) && nextFocus !== settingsAction) closeSettingsPanel();
});
document.addEventListener("pointerdown", event => {
  if (!event.target.closest("#settings-action") && !settingsPanel.contains(event.target)) closeSettingsPanel();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || settingsPanel.classList.contains("hidden")) return;
  event.preventDefault();
  event.stopPropagation();
  closeSettingsPanel({ returnFocus: true });
}, true);
$("#close-find").onclick = closeFind;
$("#toggle-replace").onclick = () => setReplaceOpen(!findState.replaceOpen, { focus: true });
findPrevious.onclick = () => moveFindMatch(-1);
findNext.onclick = () => moveFindMatch(1);
findQuery.addEventListener("input", event => {
  findState.query = event.target.value;
  refreshFindResults();
});
findField.addEventListener("change", event => {
  findState.field = event.target.value;
  refreshFindResults();
});
findMatchCase.onclick = () => {
  findState.caseSensitive = !findState.caseSensitive;
  findMatchCase.setAttribute("aria-pressed", String(findState.caseSensitive));
  refreshFindResults();
};
replaceQuery.addEventListener("input", event => {
  findState.replacement = event.target.value;
});
findQuery.addEventListener("keydown", event => {
  if (isImeKey(event)) return;
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    moveFindMatch(event.shiftKey ? -1 : 1);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  }
});
replaceQuery.addEventListener("keydown", event => {
  if (isImeKey(event)) return;
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    replaceCurrent.click();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  }
});
findBar.addEventListener("keydown", event => {
  if (event.key !== "Escape" || [findQuery, replaceQuery].includes(event.target)) return;
  event.preventDefault();
  event.stopPropagation();
  closeFind();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !findMenu.classList.contains("hidden")) {
    event.preventDefault();
    closeFindMenu({ returnFocus: true });
    return;
  }
  if (event.key !== "Escape" || event.defaultPrevented || !findState.open) return;
  if (document.querySelector(".modal:not(.hidden)")) return;
  event.preventDefault();
  closeFind();
});
function replacementStatus(plan) {
  const fields = `${plan.fieldCount} field${plan.fieldCount === 1 ? "" : "s"}`;
  const tracks = `${plan.trackCount} track${plan.trackCount === 1 ? "" : "s"}`;
  return `Replaced text in ${fields} across ${tracks}.`;
}
function applyReplacement(plan, mode, { undoable = true } = {}) {
  if (!plan.fieldCount) {
    if (mode === "current") moveFindMatch(1);
    return status("No matching fields would change.");
  }
  if (!applyAction(plan.action, true)) return;
  if (!undoable) clearHistory();
  if (undoable) record(plan.action);
  render();
  if (mode === "current") moveFindMatch(1);
  updateControls();
  status(replacementStatus(plan));
}
function requestReplacement(matches, mode) {
  if (savingChanges || revertingSelection || !findState.query || !matches.length) return;
  const plan = findReplaceAction(state.tracks, matches, findState.query, findState.replacement, {
    caseSensitive: findState.caseSensitive,
    tracksById: state.tracksById,
    searchableFields: searchable,
  });
  if (plan.error) return statusError("Could not replace text.", plan.error);
  if (!plan.fieldCount) {
    if (mode === "current") moveFindMatch(1);
    return status("No matching fields would change.");
  }
  if (plan.undoBytes <= maxFindReplaceUndoBytes) {
    applyReplacement(plan, mode);
    return;
  }
  pendingReplacement = { plan, mode };
  $("#replace-undo-warning").textContent =
    `Replacing text in ${plan.fieldCount.toLocaleString()} fields exceeds the undo limit. `
    + "Narrow your search, or continue without undo and clear the undo and redo history. "
    + "Files change only when you save.";
  showModal(replaceUndoModal);
}
replaceCurrent.onclick = () => {
  const match = currentFindMatch();
  if (match) requestReplacement([match], "current");
};
replaceAll.onclick = () => requestReplacement([...findState.matches], "all");
$("#cancel-replace-without-undo").onclick = () => {
  pendingReplacement = null;
  hideModal(replaceUndoModal);
};
$("#confirm-replace-without-undo").onclick = () => {
  const pending = pendingReplacement;
  pendingReplacement = null;
  hideModal(replaceUndoModal);
  if (pending) applyReplacement(pending.plan, pending.mode, { undoable: false });
};
replaceUndoModal.addEventListener("pointerdown", event => {
  if (event.target === replaceUndoModal) $("#cancel-replace-without-undo").click();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || replaceUndoModal.classList.contains("hidden")) return;
  event.preventDefault();
  $("#cancel-replace-without-undo").click();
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
grid.addEventListener("scroll", handleVirtualScroll, { passive: true });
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
function selectCell(row, key, additive = false, { revealHorizontally = false } = {}) {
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
  $("#grid-wrap").focus();
}
function closeContextMenu(returnFocus = false) {
  contextCell = null;
  contextMenu.classList.add("hidden");
  if (returnFocus) contextMenuReturnFocus?.focus?.();
  contextMenuReturnFocus = null;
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
  const targets = selectedCells().filter(cell => cell.key !== "coverPath");
  const fallback = { trackId: state.tracks[row].id, key };
  if ((targets.length ? targets : [fallback]).some(target => target.key === "trackNumber")) {
    const normalized = normalizeTrackNumber(value);
    if (!normalized.valid) {
      status(normalized.error);
      const input = body.querySelector("td.cell input");
      input?.setAttribute("aria-invalid", "true");
      scheduleUiCallback(() => input?.focus());
      return false;
    }
  }
  try {
    for (const target of targets.length ? targets : [fallback]) {
      if (target.key === "filename") filenameForTrack(state.tracks[targetForTrackId(target.trackId, target.key)?.row ?? row], value);
    }
  } catch (error) {
    status(error.message);
    const input = body.querySelector("td.cell input");
    input?.setAttribute("aria-invalid", "true");
    scheduleUiCallback(() => input?.focus());
    return false;
  }
  const result = updateTracks((targets.length ? targets : [fallback]).map(({ trackId: targetId, key: targetKey }) => {
    const target = targetForTrackId(targetId, targetKey);
    if (!target) return null;
    const { row: targetRow } = target;
    const track = state.tracks[targetRow];
    return { track, values: { [targetKey]: targetKey === "filename" ? filenameForTrack(track, value) : value, dirty: true } };
  }).filter(Boolean));
  if (result === null) {
    const input = body.querySelector("td.cell input");
    input?.setAttribute("aria-invalid", "true");
    scheduleUiCallback(() => input?.focus());
    return false;
  }
  stopEditing(); render();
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
  const input = body.querySelector("td.cell input");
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
function editCell(row, key, preserveSelection = false) {
  if (savingChanges || revertingSelection) return;
  if (key === "coverPath") { pickCover(row); return; }
  const track = state.tracks[row];
  if (!track) return;
  if (!preserveSelection) {
    state.selected.clear(); clearSelectionClasses(); state.selected.addCell(track.id, key);
    invalidateSelectionBounds(); selectionAnchor = { row, key }; activeCell = { row, key };
  }
  revealRow(row);
  state.editing = { trackId: track.id, key }; render();
  const td = cellAt(row, editable.indexOf(key));
  if (!td) { stopEditing(); render(); return; }
  setCellSelected(td, true);
  const input = document.createElement("input"); input.value = displayValue(track, key); td.replaceChildren(input); input.focus(); input.select(); input.addEventListener("keydown", e => {
    if (isImeKey(e)) return;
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
  refreshFindResults({ preserveViewport: true, reveal: false });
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
        : `Loaded ${job.loaded} track${job.loaded === 1 ? "" : "s"} after scanning ${progress.scanned} file${progress.scanned === 1 ? "" : "s"}.${notLoadedWarning}${tagWarning}`;
      if (issueTotal) {
        statusWithImportIssues(finalStatus, counts, issues);
      } else {
        status(finalStatus);
      }
    } else status(`Loaded ${job.loaded} track${job.loaded === 1 ? "" : "s"}; scanned ${progress.scanned} file${progress.scanned === 1 ? "" : "s"}…`);
  });
  if (added) render();
  void drainDeferredOpenPaths();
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
    const reason = document.createElement("span");
    path.className = "import-issue-path";
    reason.className = "import-issue-reason";
    path.textContent = issue.path;
    const presentation = errorPresentation(issue.reason, issue.category === "tagRead" ? "This file was loaded, but its metadata could not be read." : "This file could not be loaded.");
    reason.textContent = issue.diagnostic ? errorDetails(issue.reason) : presentation.message;
    item.append(path, reason);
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
const systemDarkTheme = window.matchMedia("(prefers-color-scheme: dark)");
function storedTheme() {
  try {
    return resolveTheme(localStorage.getItem("vauta-theme"), localStorage.getItem("vauta-dark-mode"));
  } catch {
    // Fall through to the automatic theme when storage is unavailable.
    return "auto";
  }
}
function applyTheme(theme) {
  document.documentElement.classList.toggle("dark", isDarkTheme(theme, systemDarkTheme.matches));
}
darkMode.querySelector(`input[value="${storedTheme()}"]`).checked = true;
darkMode.addEventListener("change", event => {
  if (event.target.name !== "theme") return;
  document.documentElement.classList.add("theme-changing");
  applyTheme(event.target.value);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.documentElement.classList.remove("theme-changing");
  }));
  try {
    localStorage.setItem("vauta-theme", event.target.value);
    localStorage.removeItem("vauta-dark-mode");
  } catch (error) {
    console.warn("Could not save the appearance setting", error);
  }
});
systemDarkTheme.addEventListener("change", () => {
  if (darkMode.querySelector('input[value="auto"]:checked')) applyTheme("auto");
});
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
  const estimatedRow = selectionRowAtPoint(state.tracks.length, grid.scrollTop, projectedY, headerBottom, gridRect.bottom, ROW_HEIGHT, true);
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
body.addEventListener("selectstart", e => { if (!state.editing && !e.target.closest("input")) e.preventDefault(); });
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
    const input = body.querySelector("td.cell input");
    const editing = editingTarget();
    commitEdit(input?.value ?? (editing ? displayValue(state.tracks[editing.row], editing.key) : ""), false);
  }
  if (!state.selected.hasCell(targetTrack.id, target.key)) selectCell(target.row, target.key);
  contextCell = { trackId: targetTrack.id, key: target.key };
  contextMenuReturnFocus = grid;
  previewContextAction.classList.toggle("hidden", target.key !== "coverPath" || !targetTrack?.hasArtwork);
  extractCoverContextAction.classList.toggle("hidden", target.key !== "coverPath" || !targetTrack?.hasArtwork);
  updateSelectionControls();
  updateContextMenuActions();
  contextMenu.style.left = `${Math.min(x, window.innerWidth - contextMenu.offsetWidth - 6)}px`;
  contextMenu.style.top = `${Math.min(y, window.innerHeight - contextMenu.offsetHeight - 6)}px`;
  contextMenu.classList.remove("hidden");
  // Measure after it becomes visible so a menu near an edge stays on-screen.
  contextMenu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - contextMenu.offsetWidth - 6))}px`;
  contextMenu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - contextMenu.offsetHeight - 6))}px`;
  requestAnimationFrame(() => contextMenu.querySelector('[role="menuitem"]:not(.hidden):not([disabled])')?.focus());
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
contextMenu.addEventListener("click", e => {
  const action = e.target.closest("button")?.dataset.action;
  const target = contextCell ? targetForTrackId(contextCell.trackId, contextCell.key) : null;
  // Return focus to the grid first; actions that open an editor or dialog move it on.
  closeContextMenu(true);
  if (!action || !target || savingChanges || revertingSelection) return;
  if (action === "edit") editCell(target.row, target.key);
  else if (action === "revert") void revertSelection();
  else if (action === "clear") void clearCells(selectedCells());
  else if (action === "remove") requestTrackRemoval(selectedRows().map(row => state.tracks[row]).filter(Boolean));
  else if (action === "copy") void copySelection();
  else if (action === "paste") void pasteSelection();
  else if (action === "preview") {
    const track = state.tracks[target.row];
    if (track?.hasArtwork) void previewCoverArt(track);
  } else if (action === "extract-cover") {
    const track = state.tracks[target.row];
    if (track?.hasArtwork) void extractCoverArt(track);
  }
});
const shortcutModifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
$("#find-action").title = `Find tracks (${shortcutModifier}F)`;
findMenu.querySelector('[data-find-mode="find"] kbd').textContent = `${shortcutModifier}F`;
findMenu.querySelector('[data-find-mode="replace"] kbd').textContent = shortcutLabel("F", navigator.platform, { shift: true });
contextMenu.querySelector('[data-shortcut="copy"]').textContent = `${shortcutModifier}C`;
contextMenu.querySelector('[data-shortcut="paste"]').textContent = `${shortcutModifier}V`;
contextMenu.querySelector('[data-shortcut="revert"]').textContent = `${shortcutModifier}R`;
contextMenu.querySelector('[data-shortcut="clear"]').textContent = shortcutModifier === "⌘" ? "⌫" : "Backspace";
document.addEventListener("pointerdown", e => { if (!e.target.closest("#cell-context-menu")) closeContextMenu(); }, true);
window.addEventListener("blur", closeContextMenu);
installMenuKeyboard(contextMenu, {
  items: enabledMenuItems(contextMenu),
  close: () => closeContextMenu(true),
  closeOnTab: true,
});
// WebKit clears focus on mousedown over a button, so only a move to another
// element closes the menu. Closing on any focus loss would hide the menu before
// a mouse click on one of its items lands.
contextMenu.addEventListener("focusout", event => {
  if (event.relatedTarget && !contextMenu.contains(event.relatedTarget)) closeContextMenu();
});
const coverPreviewModal = $("#cover-preview-modal");
const coverPreviewImage = $("#cover-preview-image");
const coverPreviewLoading = $("#cover-preview-loading");
const extractCoverPreviewAction = $("#extract-cover-preview");
let coverPreviewRequest = 0;
let activeCoverPreviewPath = null;
let activeCoverPreviewTrack = null;
function releaseCoverPreviewPath() {
  if (!activeCoverPreviewPath) return;
  releaseActiveTempCoverPath(activeCoverPreviewPath);
  activeCoverPreviewPath = null;
}
function closeCoverPreview() {
  coverPreviewRequest += 1;
  coverPreviewImage.removeAttribute("src");
  releaseCoverPreviewPath();
  activeCoverPreviewTrack = null;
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
async function previewCoverArt(track) {
  const request = ++coverPreviewRequest;
  coverPreviewImage.removeAttribute("src");
  releaseCoverPreviewPath();
  activeCoverPreviewTrack = null;
  extractCoverPreviewAction.disabled = true;
  coverPreviewImage.classList.add("hidden");
  coverPreviewLoading.classList.remove("hidden");
  coverPreviewImage.alt = track.album ? `Cover art for ${track.album}` : `Cover art for ${track.filename}`;
  showModal(coverPreviewModal);
  const path = track.coverPath || await ensureTrackCover(track);
  if (request !== coverPreviewRequest || coverPreviewModal.classList.contains("hidden")) return;
  if (!path) {
    closeCoverPreview();
    return status("This cover art could not be loaded.");
  }
  if (retainActiveTempCoverPath(path)) activeCoverPreviewPath = path;
  activeCoverPreviewTrack = track;
  extractCoverPreviewAction.disabled = !activeCoverPreviewPath;
  coverPreviewImage.onload = () => {
    if (request !== coverPreviewRequest) return;
    coverPreviewLoading.classList.add("hidden");
    coverPreviewImage.classList.remove("hidden");
  };
  coverPreviewImage.onerror = () => {
    if (request !== coverPreviewRequest) return;
    closeCoverPreview();
    status("This cover art could not be displayed.");
  };
  coverPreviewImage.src = assetUrl(path);
}
$("#close-cover-preview").onclick = closeCoverPreview;
extractCoverPreviewAction.onclick = () => {
  if (activeCoverPreviewTrack && activeCoverPreviewPath) {
    void extractCoverArt(activeCoverPreviewTrack, activeCoverPreviewPath);
  }
};
coverPreviewModal.addEventListener("pointerdown", event => {
  if (event.target === coverPreviewModal) closeCoverPreview();
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || coverPreviewModal.classList.contains("hidden")) return;
  event.preventDefault();
  closeCoverPreview();
});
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
  progressBar.style.width = `${percent}%`;
  progressText.textContent = `Saving ${completed} of ${total} track${total === 1 ? "" : "s"}…`;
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
  showModal(progressModal);
  progressText.textContent = `Saving ${changed.length} track${changed.length === 1 ? "" : "s"}…`;
  progressBar.style.width = "0%";
  try {
    const result = await invoke("save_tracks", { tracks: submitted, jobId: activeSaveJob });
    if (!result || !Array.isArray(result.successful) || !Array.isArray(result.failed)) throw new Error("Vauta could not read the save result.");
    result.successful.forEach(({ index, path, sourceRevision, hasArtwork }) => {
      const track = changed[index];
      if (!track) return;
      const oldCoverPath = track.coverPath;
      acknowledgeTrackSave(track, submitted[index], path, sourceRevision, hasArtwork);
      if (oldCoverPath && oldCoverPath !== track.coverPath) queueTempCoverCleanup([oldCoverPath]);
      cancelQueuedCoverPreviewForTrack(track.id);
      originalCoverLoadPromises.delete(track.id);
      coverPreviewLoadPromises.delete(track.id);
      if (saveRemovalIds.has(track.id)) removeOnSuccess.push(track);
      invalidateCells(track.id);
    });
    renameRemovalHistory(state.undo, state.redo, result.successful.map(({ index, path }) => ({ oldPath: submitted[index].canonicalPath || submitted[index].path, newPath: path, filename: submitted[index].filename })));
    enforceHistoryBudget();
    if (result.successful.length) dirtyCounter.bump();
    if (result.successful.length) selectionControlsCacheValid = false;
    if (result.successful.length) state.trackPaths = new Set(state.tracks.map(track => trackFileIdentity(track)));
    saveFailureRecords = mergeSaveFailures(saveFailureRecords, submitted, result.successful, result.failed);
    const saved = result.successful.length, failed = saveFailureRecords.length;
    status(failed ? `Saved ${saved} track${saved === 1 ? "" : "s"}; ${failed} file${failed === 1 ? " remains" : "s remain"} unsaved.` : `Saved ${saved} track${saved === 1 ? "" : "s"}.`);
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
    hideModal(progressModal);
    updateControls();
    continueQueuedClose();
  }
}
saveButton.onclick = () => { void saveAll(); };
function firstVisibleCell() {
  const row = Math.min(state.tracks.length - 1, Math.ceil(grid.scrollTop / ROW_HEIGHT));
  const headers = table.tHead.rows[0].cells;
  let column = editable.findIndex((_, index) => {
    const header = headers[index + 1];
    return header && header.offsetLeft + header.offsetWidth > grid.scrollLeft;
  });
  if (column < 0) column = 0;
  return { row, key: editable[column] };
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
  } else if (e.key.startsWith("Arrow")) {
    const nextRow = Math.max(0, Math.min(state.tracks.length - 1, r + (e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0)));
    const nextCol = Math.max(0, Math.min(editable.length - 1, col + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0)));
    const target = { row: nextRow, key: editable[nextCol] };
    if (e.shiftKey) {
      selectRange(selectionAnchor || { row: r, key }, target, false, true);
      activeCell = target;
      if (revealRow(nextRow)) render();
      revealColumn(nextCol);
    } else selectCell(nextRow, target.key, false, { revealHorizontally: true });
    e.preventDefault();
  } else if (e.key.length === 1 && key !== "coverPath" && !e.metaKey && (!e.ctrlKey || e.altKey)) {
    editCell(r, key, preserveSelection);
    const input = body.querySelector("td.cell input");
    if (input) { input.value = e.key; input.setSelectionRange(1, 1); }
    e.preventDefault();
  }
});
async function copyCoverToSystemClipboard(track) {
  let retainedPath = null;
  try {
    const path = track.coverPath || await ensureTrackCover(track);
    if (!path) return status("This cover art could not be loaded.");
    if (retainActiveTempCoverPath(path)) retainedPath = path;
    await invoke("copy_cover_art_to_clipboard", { path }); status("Copied cover art.");
  }
  catch (error) { console.error("Could not copy cover art to the system clipboard", error); statusError("Could not copy cover art.", error); }
  finally { releaseActiveTempCoverPath(retainedPath); }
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
  selectionCount.textContent = `${selectedCount} cell${selectedCount === 1 ? "" : "s"}`;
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
    await copyCoverToSystemClipboard(track);
    return;
  }
  const serialized = selectedText();
  if (!serialized.ok) return status(`Could not copy selected cells: ${serialized.error}`);
  const text = serialized.text;
  try {
    parseClipboardText(text);
    if (clipboardData) clipboardData.setData("text/plain", text);
    else await invoke("write_text_to_clipboard", { text });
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
  const matrix = parseClipboardText(text);
  const updates = pasteTrackUpdates(snapshot.tracks, snapshot.targets, snapshot.fields, snapshot.bounds, matrix)
    .filter(({ track }) => state.tracksById.get(track.id) === track);
  if (!updates.length) return status("Select text cells to paste into.");
  // null reports rejected validation; false is a valid paste with no changes.
  if (updateTracks(updates) === null) return;
  render();
  status(`Pasted cell value${updates.length === 1 ? "" : "s"}.`);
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
      status("Processing pasted artwork…");
      const path = await invoke("paste_cover_art_from_clipboard");
      await installPastedCover(path, snapshot);
      return;
    }
    const text = clipboardData
      ? clipboardData.getData("text/plain")
      : await invoke("read_text_from_clipboard");
    pasteText(text, snapshot);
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
const deferredOpenPaths = new Set();
let deferredOpenPathBytes = 0;
let rejectedOpenPathCount = 0;
let drainingDeferredOpenPaths = false;
function enqueueDeferredOpenPaths(paths) {
  let rejected = 0;
  for (const path of paths) {
    if (deferredOpenPaths.has(path)) continue;
    if (typeof path !== "string" || path.length > 32_768 || deferredOpenPaths.size >= MAX_SESSION_TRACKS
        || deferredOpenPathBytes + path.length * 2 > maxDeferredOpenPathBytes) {
      rejected += 1;
      continue;
    }
    deferredOpenPaths.add(path);
    deferredOpenPathBytes += path.length * 2;
  }
  if (rejected) reportRejectedOpenPaths(rejected);
}
function reportRejectedOpenPaths(count) {
  if (!Number.isSafeInteger(count) || count <= 0) return;
  rejectedOpenPathCount += count;
  const single = rejectedOpenPathCount === 1;
  status(`${rejectedOpenPathCount} file-open request${single ? " was" : "s were"} not loaded. Rename any file whose name has unsupported characters, or reopen the files after the current import or recovery finishes.`);
}
async function drainDeferredOpenPaths() {
  if (drainingDeferredOpenPaths || startupRecoveryBlocked || filenameRenameInProgress) return;
  drainingDeferredOpenPaths = true;
  try {
    while (deferredOpenPaths.size && !startupRecoveryBlocked && !filenameRenameInProgress) {
      const paths = [];
      for (const path of deferredOpenPaths) { paths.push(path); if (paths.length === 512) break; }
      // Both started and queued imports count as acceptance. Rejection leaves
      // this batch intact for the next completion, open event, or recovery retry.
      if (!await addPaths(paths)) break;
      for (const path of paths) { deferredOpenPaths.delete(path); deferredOpenPathBytes -= path.length * 2; }
    }
  } finally {
    drainingDeferredOpenPaths = false;
  }
}
const openPathsListenerReady = listenWithRetry("open-paths", event => {
  enqueueDeferredOpenPaths(event.payload);
  void activateEditorStartup();
});
const openPathRejectionsListenerReady = listenWithRetry("open-paths-rejected", event => {
  reportRejectedOpenPaths(event.payload);
});
async function activateEditorStartup() {
  try {
    await Promise.all([trackLoadProgressListenerReady, openPathsListenerReady, openPathRejectionsListenerReady]);
    if (startupRecoveryBlocked) return;
    if (!editorStartupActivated) {
      editorStartupActivated = true;
      enqueueDeferredOpenPaths(await invoke("take_pending_open_paths"));
    }
    await drainDeferredOpenPaths();
    if (!startupRecoveryBlocked && !statusEl.textContent) status("Ready.");
  } catch (error) {
    editorStartupActivated = false;
    console.error("Could not initialize operating-system file opening", error);
    statusError("Could not receive files opened from the system.", error);
  }
}
function startupRecoveryDetails(statusValue) {
  const issueLines = statusValue.issues.map(issue => `${recoveryWorkflowLabel(issue.workflow)}: ${errorDetails(issue.message)}`);
  if (statusValue.omittedIssueCount) issueLines.push(`${statusValue.omittedIssueCount} more recovery problem${statusValue.omittedIssueCount === 1 ? " was" : "s were"} omitted.`);
  return [`Recovery folder: ${statusValue.recoveryDirectory}`, ...issueLines].join("\n");
}
function setRecoverySummary(message) {
  startupRecoverySummary.textContent = message;
  startupRecoverySummary.title = "";
}
function recoveryActionError(fallback, error) {
  const presentation = errorPresentation(error, fallback);
  setRecoverySummary(presentation.message);
  startupRecoveryIssues.querySelector("[data-action-error]")?.remove();
  const item = document.createElement("li");
  item.dataset.actionError = "true";
  item.textContent = presentation.detail || presentation.message;
  startupRecoveryIssues.append(item);
  startupRecovery.dataset.actionError = presentation.detail || presentation.message;
}
function presentStartupRecovery(statusValue) {
  startupRecoveryBlocked = Boolean(statusValue.blocked);
  if (startupRecoveryBlocked) artworkDropPreview.cancelDrag();
  $("#close-save").disabled = startupRecoveryBlocked;
  if (!startupRecoveryBlocked) {
    document.documentElement.dataset.startupMode = "editor";
    void activateEditorStartup();
    if (startupRecoveryPresented) scheduleUiCallback(() => openDirectory.focus());
    return;
  }
  startupRecoveryPresented = true;
  // Cancel an open artwork prompt so its pending edit settles and Save or Quit
  // waiting on it can continue after recovery.
  if (pendingCoverConfirmation) settleCoverConfirmation(false);
  closePromptOpen = false;
  modalReturnFocus = null;
  document.querySelectorAll(".modal:not(.hidden)").forEach(modal => modal.classList.add("hidden"));
  document.documentElement.dataset.startupMode = "recovery";
  const count = statusValue.issues.length + (statusValue.omittedIssueCount || 0);
  setRecoverySummary(count === 1
    ? "1 unresolved recovery problem."
    : `${count} unresolved recovery problems.`);
  startupRecovery.dataset.actionError = "";
  startupRecoveryDirectory.textContent = `Recovery folder: ${statusValue.recoveryDirectory}`;
  startupRecoveryIssues.replaceChildren(...statusValue.issues.map(issue => {
    const item = document.createElement("li");
    const workflow = recoveryWorkflowLabel(issue.workflow);
    const presentation = errorPresentation(issue.message, "Recovery could not finish. Retry recovery.");
    item.textContent = `${workflow}: ${presentation.message}`;
    item.title = presentation.detail;
    return item;
  }));
  startupRecovery.dataset.details = startupRecoveryDetails(statusValue);
  scheduleUiCallback(() => retryStartupRecovery.focus());
}
retryStartupRecovery.onclick = async () => {
  const retryCount = Number(startupRecovery.dataset.retryCount || 0) + 1;
  retryStartupRecovery.disabled = true;
  retryStartupRecovery.setAttribute("aria-busy", "true");
  setRecoverySummary("Retrying recovery…");
  try {
    presentStartupRecovery(await invoke("retry_startup_recovery"));
  } catch (error) {
    recoveryActionError("Could not retry recovery.", error);
  } finally {
    startupRecovery.dataset.retryCount = String(retryCount);
    retryStartupRecovery.disabled = false;
    retryStartupRecovery.removeAttribute("aria-busy");
  }
};
showStartupRecoveryFiles.onclick = async () => {
  if (showStartupRecoveryFiles.disabled) return;
  showStartupRecoveryFiles.disabled = true;
  showStartupRecoveryFiles.setAttribute("aria-busy", "true");
  setRecoverySummary("Opening the recovery folder…");
  try {
    await invoke("show_startup_recovery_files");
  } catch (error) {
    recoveryActionError("Could not open the recovery folder.", error);
  } finally {
    showStartupRecoveryFiles.disabled = false;
    showStartupRecoveryFiles.removeAttribute("aria-busy");
  }
};
copyStartupRecoveryDetails.onclick = async () => {
  try {
    const detail = startupRecovery.dataset.actionError;
    const text = `${startupRecovery.dataset.details || ""}${detail ? `\nLast recovery action: ${detail}` : ""}`;
    await invoke("write_text_to_clipboard", { text });
    setRecoverySummary("Copied recovery details.");
  } catch (error) {
    recoveryActionError("Could not copy recovery details.", error);
  }
};
quitStartupRecovery.onclick = requestAppClose;
void listenWithRetry("recovery-required", event => presentStartupRecovery(event.payload))
  .catch(error => statusError("Could not receive recovery updates.", error));
window.addEventListener("vauta-startup-ready", event => presentStartupRecovery(event.detail), { once: true });
if (window.__VAUTA_STARTUP_RECOVERY__) presentStartupRecovery(window.__VAUTA_STARTUP_RECOVERY__);
function artworkDropBlocked() {
  return startupRecoveryBlocked || savingChanges || saveWaiting || revertingSelection || filenameRenameInProgress;
}
function artworkDropTarget(position) {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  const cell = document.elementFromPoint(position.x, position.y)?.closest("td.cell");
  return cell?.dataset.key === "coverPath" ? cell : null;
}
async function applyDroppedPaths(paths, targetId) {
  const image = paths.find(artworkImagePath);
  if (targetId !== undefined && image) {
    const path = registerActiveTempCoverPath(await invoke("save_temp_image_from_path", { path: image }));
    let installed = false;
    try {
      const track = state.tracksById.get(targetId);
      if (track) {
        await preserveOriginalCovers([track]);
        installed = updateTracks([{ track, values: { coverPath: path, coverChanged: true, dirty: true } }]);
        render();
      }
    } finally {
      releaseActiveTempCoverPath(path, !installed);
    }
  } else {
    // An unresolved image destination must never turn into an audio import.
    const audioPaths = paths.filter(path => !artworkImagePath(path));
    if (audioPaths.length) addPaths(audioPaths);
    else if (image) status("Drop the image onto an artwork cell.");
  }
}
async function handleArtworkDrag(event, updateDragState = true, admitted = false) {
  const blocked = artworkDropBlocked();
  const { type, position, paths } = event.payload;
  if (updateDragState) {
    document.body.classList.toggle("drop-active", (type === "enter" || type === "over") && !blocked);
    if (type === "enter" || type === "over") artworkDropPreview.nativeHover(event.payload);
    else artworkDropPreview.end();
  }
  if (type !== "drop" || startupRecoveryBlocked || savingChanges || revertingSelection || filenameRenameInProgress || saveWaiting && !admitted) return;
  try {
    const target = artworkDropTarget(position);
    const targetId = target ? state.tracks[+target.dataset.row]?.id : undefined;
    await applyDroppedPaths(paths, targetId);
  } catch (error) { statusError("Could not use the dropped files.", error); }
}
function resolveArtworkDragCoordinates(position) {
  if (!position) return null;
  const { x, y } = position;
  const percent = Number(document.documentElement.dataset.zoomPercent);
  const revision = Number(document.documentElement.dataset.zoomRevision);
  if (!isSupportedZoomPercent(percent) || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("Zoom is not ready. Wait, then drop the image again.");
  }
  const scale = artworkDropScale(navigator.platform, window.devicePixelRatio, percent);
  return { x: x / scale, y: y / scale };
}
async function resolveArtworkDragPosition(event) {
  return { payload: { ...event.payload, position: resolveArtworkDragCoordinates(event.payload.position) } };
}
const artworkDragListener = async event => {
  const { type } = event.payload;
  if (type === "enter" || type === "over") return handleArtworkDrag(event);
  void handleArtworkDrag({ payload: { type: "leave" } });
  if (type !== "drop" || artworkDropBlocked()) return;
  const structureVersion = trackStructureVersion;
  const zoomRevision = document.documentElement?.dataset.zoomRevision;
  return runPendingEdit(async () => {
    try {
      const resolved = await resolveArtworkDragPosition(event);
      if (structureVersion !== trackStructureVersion) throw new Error("The track list changed during the drop. Drop the image again.");
      if (zoomRevision !== document.documentElement?.dataset.zoomRevision) throw new Error("Zoom changed during the drop. Drop the image again.");
      await handleArtworkDrag(resolved, false, true);
    } catch (error) { statusError("Could not determine the artwork destination.", error); }
  });
};
function handleMacosFileDrop(event) {
  event.preventDefault();
  artworkDropPreview.end();
  document.body.classList.toggle("drop-active", false);
  const files = event.dataTransfer?.files;
  if (!files?.length || files.length > 50_000) {
    if (files?.length) void invoke("read_macos_drop_paths", {fileNames: []}).catch(() => {});
    if (!artworkDropBlocked()) status("Drop between 1 and 50,000 local files or folders.");
    return Promise.resolve();
  }
  // The browser supplies the exact drop target in its own coordinate space.
  // Snapshot identity before any native IPC; :hover can disappear at release.
  const cell = event.target?.closest?.("td.cell");
  const target = cell?.dataset.key === "coverPath" ? cell : null;
  const targetId = target ? state.tracks[+target.dataset.row]?.id : undefined;
  const fileNames = Array.from(files, file => file.name);
  if (artworkDropBlocked()) {
    return invoke("read_macos_drop_paths", {fileNames}).catch(() => {});
  }
  const pathsPromise = invoke("read_macos_drop_paths", {fileNames});
  // Always consume the native snapshot, including when the edit queue is full.
  void pathsPromise.catch(() => {});
  return runPendingEdit(async () => {
    try {
      const paths = await pathsPromise;
      await applyDroppedPaths(paths, targetId);
    } catch (error) { statusError("Could not use the dropped files.", error); }
  });
}
if (navigator.platform.startsWith("Mac")) {
  void listenWithRetry("artwork-drag-hint", event => {
    if (artworkDropPreview.nativeHint(event.payload) && event.payload.phase !== "enter") {
      document.body.classList.toggle("drop-active", false);
    }
  })
    .catch(error => console.error("Artwork drag preview is unavailable", error));
  const updateMacosDragPreview = event => {
    event.preventDefault();
    document.body.classList.toggle("drop-active", !artworkDropBlocked());
    artworkDropPreview.domHover({ x: event.clientX, y: event.clientY });
  };
  document.addEventListener("dragenter", updateMacosDragPreview);
  document.addEventListener("dragover", updateMacosDragPreview);
  document.addEventListener("dragleave", event => {
    // WebKit child transitions can report null relatedTarget and edge coordinates.
    // Clear the pointer here; only the native exit ends image classification.
    if (event.relatedTarget || event.clientX > 0 && event.clientX < window.innerWidth
      && event.clientY > 0 && event.clientY < window.innerHeight) return;
    artworkDropPreview.invalidatePosition();
    document.body.classList.toggle("drop-active", false);
  });
  document.addEventListener("drop", handleMacosFileDrop);
} else {
  getCurrentWindow().onDragDropEvent(artworkDragListener);
  document.addEventListener("drop", event => event.preventDefault());
}
document.addEventListener("dragover", event => event.preventDefault());
grid.addEventListener("scroll", () => artworkDropPreview.scheduleRefresh(), { passive: true });
window.addEventListener("resize", () => artworkDropPreview.invalidatePosition());
function cancelArtworkDragPreview() {
  artworkDropPreview.cancelDrag();
  document.body.classList.toggle("drop-active", false);
}
window.addEventListener("blur", cancelArtworkDragPreview);
document.addEventListener("visibilitychange", () => { if (document.hidden) cancelArtworkDragPreview(); });
document.addEventListener("dragend", () => { artworkDropPreview.end(); document.body.classList.toggle("drop-active", false); });
document.addEventListener("keydown", event => { if (event.key === "Escape") cancelArtworkDragPreview(); }, true);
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
document.addEventListener("keydown", event => {
  if (!(event.metaKey || event.ctrlKey) || startupRecoveryBlocked) return;
  const key = event.key.toLowerCase();
  if (key === "f") {
    event.preventDefault();
    openFind({ replace: event.shiftKey });
    return;
  }
  if (event.target.closest?.("input, textarea") && ["a", "c", "v", "x", "z"].includes(key)) return;
  if (key === "r") {
    event.preventDefault();
    if (!document.querySelector(".modal:not(.hidden)") && !state.editing && !savingChanges && !revertingSelection) $("#revert-selected").click();
    return;
  }
  if (document.querySelector(".modal:not(.hidden)")) return;
  if ((savingChanges || revertingSelection) && ["s", "z", "a"].includes(key)) { event.preventDefault(); return; }
  if (key === "o") { event.preventDefault(); void openMusic(); }
  if (key === "s") { event.preventDefault(); saveButton.click(); }
  if (key === "z" && !state.editing) {
    event.preventDefault();
    event.shiftKey ? redoAction.click() : undoAction.click();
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
  if (startupRecoveryBlocked || nativePickerOpen || state.editing || saveWaiting || savingChanges || revertingSelection) return;
  if (!state.selected.size || findState.open || !findMenu.classList.contains("hidden")
    || !toolsMenu.classList.contains("hidden") || !contextMenu.classList.contains("hidden")
    || !settingsPanel.classList.contains("hidden") || document.querySelector(".modal:not(.hidden)")) return;
  if (event.target.closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
  event.preventDefault();
  clearUserSelection();
}
document.addEventListener("keydown", handleSelectionEscape);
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
    findSearchIndex.delete(trackId);
  });
  if (updated.length) {
    state.trackPaths = new Set(state.tracks.map(track => trackFileIdentity(track)));
    dirtyCounter.bump();
    filenameContentWidthCache.invalidate();
    selectionControlsCacheValid = false;
    refreshFindResults({ preserveViewport: true, reveal: false });
    applyColumnWidths();
  }
  filenameRenameInProgress = false;
  void drainDeferredOpenPaths();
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
