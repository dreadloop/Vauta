import { installZoomControls } from "./zoom.js";
import { countText, errorDetails, errorPresentation, filenameSchemeError, filenameSchemeFields, formatterCounts, formatterEntryMatchesFilter, formatterStatusLabel, formatSchemeExample, insertFilenameSchemeField, isDarkTheme, readablePath, resolveTheme } from "./track-state.js";

const tauri = window.__TAURI__;
// Must match the refusal in begin_filename_rename (src-tauri/src/lib.rs).
const IMPORT_IN_PROGRESS_ERROR = "Finish importing before renaming files.";
if (!tauri) throw new Error("Automatic Filename Formatter must run inside Vauta.");
const { invoke } = tauri.core;
const appWindow = tauri.window.getCurrentWindow();
const $ = selector => document.querySelector(selector);
const ROW_HEIGHT = 40;
const OVERSCAN = 7;
const MAX_FILES = 50_000;
const PREVIEW_DELAY = 250;
const state = {
  entries: [], pendingInputs: [], removedPaths: new Map(),
  preview: null, filteredEntries: [], filter: "all",
  revision: 0, processedRevision: 0, epoch: 0,
  processing: false, planning: false, applying: false, confirming: false,
  activePlanJob: null, confirmationPlan: null, completed: false,
  limitReached: false, closed: false,
};
let previewTimer = null;
let statusDetail = "";
let detailsOrigin = null;
let detailsSource = null;
let contextPath = null;
let contextOrigin = null;
let schemeErrorVisible = false;
const schemeInput = $("#filename-scheme");

function locked() { return state.applying || state.confirming || state.closed; }
function updating() { return state.processing || previewTimer !== null || state.revision !== state.processedRevision; }
function canRename() { return !locked() && !updating() && Boolean(state.preview?.readyCount); }
function fileCountText(count) { return countText(count, "file"); }

function rowControl(path, kind) {
  return [...document.querySelectorAll(`[data-row-action="${kind}"]`)].find(button => button.dataset.sourcePath === path);
}

function restoreFocus(origin) {
  const target = origin?.dataset.rowAction
    ? rowControl(origin.dataset.sourcePath, origin.dataset.rowAction)
    : origin;
  if (target?.isConnected && !target.disabled && !target.classList.contains("hidden")) target.focus({ preventScroll: true });
  else if ($("#result-scroll").offsetParent !== null) $("#result-scroll").focus({ preventScroll: true });
  else $("#formatter-app").focus({ preventScroll: true });
}

function closeDetails() {
  $("#error-details-modal").classList.add("hidden");
  $("#error-details-text").textContent = "";
  $("#error-details-file").textContent = "";
  $("#formatter-app").inert = state.confirming;
  const origin = detailsOrigin;
  detailsOrigin = null;
  detailsSource = null;
  if (!state.confirming) restoreFocus(origin);
}

function showDetails(detail, origin, source, filename = "") {
  if (state.confirming) return;
  closeContext();
  $("#error-details-title").textContent = filename ? "File details" : "Error details";
  $("#error-details-text").textContent = errorDetails(detail);
  $("#error-details-file").textContent = errorDetails(filename);
  $("#error-details-file").classList.toggle("hidden", !filename);
  detailsOrigin = origin;
  detailsSource = source;
  $("#formatter-app").inert = true;
  $("#error-details-modal").classList.remove("hidden");
  $("#close-error-details").focus();
}

function setStatus(message, detail = "") {
  $("#operation-status").textContent = message;
  statusDetail = errorDetails(detail);
  $("#operation-status").title = statusDetail;
  const hasDetail = statusDetail && statusDetail.replace(/[.!]$/, "") !== message.replace(/[.!]$/, "");
  $("#show-error-details").classList.toggle("hidden", !hasDetail);
  if (detailsSource === "status") closeDetails();
}
function statusError(fallback, error) {
  const presentation = errorPresentation(error, fallback);
  setStatus(presentation.message, presentation.detail);
}
$("#show-error-details").onclick = () => showDetails(statusDetail, $("#show-error-details"), "status");
$("#close-error-details").onclick = closeDetails;

function updateControls() {
  const blocked = locked();
  for (const id of ["#add-files", "#add-folders", "#use-open-files", "#retry-problems"]) $(id).disabled = blocked;
  $("#clear-sources").disabled = blocked || !state.entries.length;
  // Reading tags again cannot produce a preview until the pattern is valid.
  $("#refresh-preview").disabled = blocked || !state.entries.length || Boolean(filenameSchemeError(schemeInput.value));
  schemeInput.disabled = blocked;
  document.querySelectorAll("[data-field]").forEach(button => { button.disabled = blocked; });
  document.querySelectorAll(".row-remove").forEach(button => { button.disabled = blocked; });
  const busy = updating();
  $("#rename-files").disabled = !canRename();
  $("#rename-files").textContent = state.applying ? "Renaming…"
    : busy && state.entries.length ? "Updating preview…"
      : state.preview?.readyCount ? `Rename ${fileCountText(state.preview.readyCount)}` : "Rename files";
  $("#review-content").setAttribute("aria-busy", String(busy));
  // Before a rename, retrying only the problems would drop every other file.
  // Refresh preview covers that case; retry narrows the list to failed renames.
  $("#retry-problems").classList.toggle("hidden", busy || !state.completed || !formatterCounts(state.entries).failed);
  $("#source-summary").textContent = state.entries.length ? fileCountText(state.entries.length) : "No files added";
  $("#review-empty").classList.toggle("hidden", Boolean(state.entries.length));
  $("#review-content").classList.toggle("hidden", !state.entries.length);
  refreshCounts();
}

function refreshCounts() {
  const current = formatterCounts(state.entries);
  // Files without a preview belong to no group yet, so a zero would be a false count.
  const count = value => current.waiting ? "–" : value.toLocaleString();
  $("#count-all").textContent = state.entries.length.toLocaleString();
  $("#count-ready").textContent = count(current.ready + current.renamed);
  $("#count-unchanged").textContent = count(current.unchanged);
  $("#count-failed").textContent = count(current.failed);
  $("#ready-label").textContent = state.completed ? "Renamed" : "Ready";
  $("#action-summary").textContent = !state.entries.length ? "No files to rename"
    : updating() ? fileCountText(state.entries.length)
      : current.waiting ? `Fix the filename pattern to preview ${fileCountText(current.waiting)}`
      : state.completed ? `${current.renamed.toLocaleString()} renamed · ${current.unchanged.toLocaleString()} unchanged · ${current.failed.toLocaleString()} not renamed`
        // The filters above carry the counts; this line adds only what the rename will leave out.
        : current.failed ? (current.ready ? `${countText(current.failed, "problem file")} will be skipped` : "No files can be renamed")
          : current.ready ? "" : "Every filename already matches the pattern";
}

let renderedEntries = null;
let renderedStart = -1;
let renderedEnd = -1;
function renderRows() {
  const focused = document.activeElement?.dataset;
  const scroll = $("#result-scroll");
  const total = state.filteredEntries.length;
  const start = Math.max(0, Math.floor(scroll.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(total, start + Math.ceil(scroll.clientHeight / ROW_HEIGHT) + OVERSCAN * 2);
  if (renderedEntries === state.filteredEntries && renderedStart === start && renderedEnd === end) return;
  renderedEntries = state.filteredEntries;
  renderedStart = start;
  renderedEnd = end;
  $("#result-spacer").style.height = `${total * ROW_HEIGHT}px`;
  $("#filter-empty").classList.toggle("hidden", total !== 0);
  const container = $("#result-rows");
  container.style.transform = `translateY(${start * ROW_HEIGHT}px)`;
  container.replaceChildren(...state.filteredEntries.slice(start, end).map(entry => {
    const row = document.createElement("div");
    row.className = `result-row row-${entry.status}`;
    row.dataset.sourcePath = entry.sourcePath;
    row.setAttribute("role", "row");
    row.title = readablePath(entry.sourcePath);
    const status = document.createElement("span");
    status.className = `result-status status-${entry.status}`;
    status.setAttribute("role", "cell");
    status.textContent = formatterStatusLabel(entry.status);
    const current = document.createElement("span");
    current.className = "result-cell filename";
    current.setAttribute("role", "cell");
    current.textContent = entry.currentFilename || readablePath(entry.sourcePath);
    const proposal = document.createElement("span");
    proposal.className = "result-cell proposal";
    proposal.setAttribute("role", "cell");
    const main = document.createElement("span");
    main.className = "filename";
    main.textContent = entry.proposedFilename || "—";
    if (entry.proposedFilename) main.title = entry.proposedFilename;
    else main.classList.add("placeholder");
    proposal.append(main);
    const guidance = errorDetails(entry.reason).split(": ", 1)[0];
    const explanation = entry.reason
      ? errorPresentation(entry.reason, guidance.length <= 240 ? guidance : "Could not preview this file.") : null;
    proposal.title = explanation?.detail || "";
    if (explanation) {
      const reason = document.createElement("small");
      reason.className = `row-reason${entry.status === "failed" ? " problem" : ""}`;
      reason.textContent = explanation.message;
      proposal.append(reason);
    }
    if (explanation?.detail && (entry.status === "failed" || explanation.detail.length > 80 ||
      explanation.detail.replace(/[.!]$/, "") !== explanation.message.replace(/[.!]$/, ""))) {
      proposal.classList.add("has-details");
      const details = document.createElement("button");
      details.type = "button";
      details.className = "link-button row-details";
      details.textContent = "Details";
      details.dataset.rowAction = "details";
      details.dataset.sourcePath = entry.sourcePath;
      details.setAttribute("aria-label", `Details for ${entry.currentFilename || readablePath(entry.sourcePath)}`);
      details.onclick = () => showDetails(explanation.detail, details, "row", entry.sourcePath);
      proposal.append(details);
    }
    const actions = document.createElement("span");
    actions.className = "row-actions";
    actions.setAttribute("role", "cell");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "row-remove";
    const removeIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    removeIcon.setAttribute("viewBox", "0 0 24 24");
    removeIcon.setAttribute("aria-hidden", "true");
    const removePath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    removePath.setAttribute("d", "m7 7 10 10M17 7 7 17");
    removeIcon.append(removePath);
    remove.append(removeIcon);
    remove.title = "Remove from preview";
    remove.setAttribute("aria-label", `Remove ${entry.currentFilename || readablePath(entry.sourcePath)} from preview`);
    remove.dataset.rowAction = "remove";
    remove.dataset.sourcePath = entry.sourcePath;
    remove.disabled = locked();
    remove.onclick = () => removeSource(entry.sourcePath);
    actions.append(remove);
    row.oncontextmenu = event => openContext(event, entry.sourcePath, remove);
    remove.onkeydown = event => {
      if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) openContext(event, entry.sourcePath, remove);
    };
    row.append(status, current, proposal, actions);
    return row;
  }));
  if (focused?.rowAction && !$("#formatter-app").inert) {
    (rowControl(focused.sourcePath, focused.rowAction) || scroll).focus({ preventScroll: true });
  }
}

function applyFilter(filter = state.filter, resetScroll = true) {
  state.filter = filter;
  document.querySelectorAll("[data-filter]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.filter === filter)));
  state.filteredEntries = state.entries.filter(entry => formatterEntryMatchesFilter(entry, filter));
  if (resetScroll) $("#result-scroll").scrollTop = 0;
  renderRows();
}
let scrollRenderFrame = null;
function scheduleScrollRender() {
  if (scrollRenderFrame !== null) return;
  scrollRenderFrame = requestAnimationFrame(() => { scrollRenderFrame = null; renderRows(); });
}
$("#result-scroll").addEventListener("scroll", () => { closeContext(); scheduleScrollRender(); }, { passive: true });
new ResizeObserver(renderRows).observe($("#result-scroll"));
document.querySelectorAll("[data-filter]").forEach(button => button.addEventListener("click", () => applyFilter(button.dataset.filter)));

function closeContext(restore = false) {
  $("#row-context-menu").classList.add("hidden");
  const origin = contextOrigin;
  contextPath = null;
  contextOrigin = null;
  if (restore) restoreFocus(origin);
}
function openContext(event, path, origin) {
  event.preventDefault();
  if (locked()) return;
  contextPath = path;
  contextOrigin = origin;
  const menu = $("#row-context-menu");
  menu.classList.remove("hidden");
  const anchor = origin.getBoundingClientRect();
  const rect = menu.getBoundingClientRect();
  const keyboard = event.type === "keydown";
  menu.style.left = `${Math.max(8, Math.min(keyboard ? anchor.left : event.clientX, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(keyboard ? anchor.bottom : event.clientY, window.innerHeight - rect.height - 8))}px`;
  $("#remove-context-track").focus();
}
$("#remove-context-track").onclick = () => {
  const path = contextPath;
  closeContext();
  if (path) removeSource(path);
};
document.addEventListener("pointerdown", event => {
  if (!event.target.closest("#row-context-menu")) closeContext();
});

function schedulePreview(delay = 0) {
  if (locked()) return;
  clearTimeout(previewTimer);
  state.revision++;
  state.preview = null;
  state.completed = false;
  // Membership is independent of a native plan. Mark old proposals as pending
  // immediately; they cannot be applied while a replacement plan is queued.
  state.entries = state.entries.map(entry => entry.discoveryProblem || entry.incomingId ? entry : { ...entry, currentFilename: entry.status === "renamed" ? entry.proposedFilename : entry.currentFilename, status: "pending", reason: "" });
  setStatus(state.entries.length ? "Updating preview…" : "");
  previewTimer = setTimeout(() => { previewTimer = null; updateSchemeFeedback(true); void refreshPreview(); }, delay);
  updateControls();
  applyFilter(state.filter, false);
}

function addSources(paths) {
  if (locked()) return;
  const known = new Set(state.entries.map(entry => entry.sourcePath));
  let added = 0;
  for (const path of paths || []) {
    if (typeof path !== "string" || !path || known.has(path)) continue;
    if (state.entries.length >= MAX_FILES) { state.limitReached = true; break; }
    known.add(path);
    const id = crypto.randomUUID();
    state.pendingInputs.push({ path, id });
    state.entries.push({ sourcePath: path, currentFilename: path.split(/[\\/]/).at(-1) || path,
      proposedFilename: null, status: "pending", reason: "Adding…", incomingId: id });
    added++;
  }
  if (!added) {
    setStatus(state.limitReached ? "The 50,000-file limit has been reached." : "Those files are already in the preview.");
    return;
  }
  closeContext();
  state.filter = "all";
  schedulePreview();
}

async function pickSources(command, description) {
  if (locked()) return;
  const epoch = state.epoch;
  try {
    const paths = await invoke(command);
    if (!locked() && epoch === state.epoch && paths?.length) addSources(paths);
  } catch (error) { if (!state.closed) statusError(`Could not add ${description}.`, error); }
}
$("#add-files").onclick = () => { void pickSources("select_audio_files", "audio files"); };
$("#add-folders").onclick = () => { void pickSources("select_directories", "folders"); };
$("#clear-sources").onclick = () => {
  if (locked()) return;
  closeContext();
  if (detailsSource === "row") closeDetails();
  state.epoch++;
  state.entries = [];
  state.pendingInputs = [];
  state.removedPaths.clear();
  state.limitReached = false;
  schedulePreview();
};

function removeSource(path) {
  if (locked()) return;
  const entry = state.entries.find(entry => entry.sourcePath === path);
  if (!entry) return;
  const index = state.filteredEntries.findIndex(entry => entry.sourcePath === path);
  if (!entry.incomingId && state.processing) state.removedPaths.set(path, state.revision + 1);
  state.entries = state.entries.filter(entry => entry.sourcePath !== path);
  state.pendingInputs = state.pendingInputs.filter(input => input.path !== path);
  if (detailsSource === "row") closeDetails();
  schedulePreview();
  const neighbor = state.filteredEntries[Math.min(Math.max(0, index), state.filteredEntries.length - 1)];
  (rowControl(neighbor?.sourcePath, "remove") || $("#result-scroll")).focus({ preventScroll: true });
}

// A single worker owns native discovery and planning. Later edits replace the
// pending revision, never start a competing plan in the single-plan native store.
async function refreshPreview() {
  if (state.processing || locked()) return;
  state.processing = true;
  const epoch = state.epoch;
  let revision = state.revision;
  let discoveryNotice = "";
  updateControls();
  try {
    if (state.pendingInputs.length) {
      const inputs = state.pendingInputs.splice(0);
      const ids = new Set(inputs.map(input => input.id));
      setStatus("Scanning files and folders…");
      try {
        const discovered = await invoke("collect_filename_sources", { paths: inputs.map(input => input.path) });
        if (epoch !== state.epoch || state.closed) return;
        const selectedIds = new Set(state.entries.map(entry => entry.incomingId));
        const selectedInputs = inputs.filter(input => selectedIds.has(input.id));
        if (selectedInputs.length !== inputs.length) {
          // Flattened discovery cannot attribute a child to an input folder.
          // Repeat only the remaining inputs when one was removed mid-scan.
          state.pendingInputs = [...selectedInputs, ...state.pendingInputs];
          return;
        }
        state.entries = state.entries.filter(entry => !ids.has(entry.incomingId));
        const known = new Set(state.entries.map(entry => entry.sourcePath));
        let additions = 0;
        for (const entry of discovered.entries) {
          if (known.has(entry.sourcePath) || (state.removedPaths.get(entry.sourcePath) || 0) > revision) continue;
          if (state.entries.length >= MAX_FILES) { state.limitReached = true; break; }
          known.add(entry.sourcePath);
          state.entries.push({ ...entry, discoveryProblem: entry.status === "failed" });
          additions++;
        }
        state.limitReached ||= discovered.limitReached;
        if (!discovered.entries.length) discoveryNotice = "No audio files were found.";
        else if (!additions) discoveryNotice = "Those files are already in the preview.";
      } catch (error) {
        if (epoch !== state.epoch || state.closed) return;
        const detail = errorDetails(error);
        state.entries = state.entries.map(entry => ids.has(entry.incomingId)
          ? { ...entry, incomingId: null, discoveryProblem: true, status: "failed", reason: detail } : entry);
      }
      updateControls();
      applyFilter(state.filter, false);
      // Include additions and the latest pattern together after discovery. A
      // pending debounce or further discovery will restart this worker below.
      if (state.pendingInputs.length || previewTimer !== null) return;
    }
    revision = state.revision;
    const files = state.entries.filter(entry => !entry.discoveryProblem && !entry.incomingId);
    if (!files.length) {
      state.processedRevision = revision;
      setStatus(state.entries.length ? "No files are ready. Check the problems shown." : discoveryNotice);
      return;
    }
    // The pattern field explains this error. Files wait without a native plan
    // instead of each reporting the same pattern problem.
    if (filenameSchemeError(schemeInput.value)) {
      state.entries = state.entries.map(entry => entry.discoveryProblem || entry.incomingId ? entry
        : { ...entry, status: "waiting", reason: "", proposedFilename: null });
      state.processedRevision = revision;
      setStatus(discoveryNotice);
      return;
    }
    state.planning = true;
    state.activePlanJob = crypto.randomUUID();
    setStatus("Reading tags…");
    const preview = await invoke("plan_filename_renames", { paths: files.map(entry => entry.sourcePath), scheme: schemeInput.value, jobId: state.activePlanJob });
    if (epoch !== state.epoch || revision !== state.revision || state.closed) return;
    // Native canonicalization and portable deduplication also settle aliases
    // added in separate batches. Its returned membership is authoritative.
    state.entries = [...preview.entries, ...state.entries.filter(entry => entry.discoveryProblem)];
    state.preview = preview;
    state.processedRevision = revision;
    state.limitReached ||= preview.limitReached;
    setStatus(state.limitReached ? "Preview stopped at the 50,000-file limit." : discoveryNotice);
  } catch (error) {
    if (epoch === state.epoch && revision === state.revision && !state.closed) {
      state.preview = null;
      state.processedRevision = revision;
      state.entries = state.entries.map(entry => entry.discoveryProblem ? entry : { ...entry, status: "failed", reason: errorDetails(error), proposedFilename: null });
      statusError("Could not preview filenames.", error);
    }
  } finally {
    state.activePlanJob = null;
    state.planning = false;
    state.processing = false;
    state.removedPaths.clear();
    updateControls();
    applyFilter(state.filter, false);
    if (!locked() && previewTimer === null && state.processedRevision !== state.revision) void refreshPreview();
  }
}

tauri.event.listen("filename-rename-plan-progress", event => {
  if (event.payload?.jobId !== state.activePlanJob || !event.payload.total || state.closed) return;
  setStatus(`Reading tags for ${event.payload.completed.toLocaleString()} of ${fileCountText(event.payload.total)}…`);
});

const pendingEditorRequests = new Map();
tauri.event.listen("editor-paths-response", event => {
  const request = pendingEditorRequests.get(event.payload?.requestId);
  if (!request) return;
  pendingEditorRequests.delete(event.payload.requestId);
  request(event.payload.paths || []);
});
function requestOpenEditorFiles() {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => { pendingEditorRequests.delete(requestId); reject(new Error("Vauta did not respond with its open files. Try again.")); }, 5000);
    pendingEditorRequests.set(requestId, paths => { clearTimeout(timeout); resolve(paths); });
    invoke("request_editor_paths", { requestId }).catch(error => { clearTimeout(timeout); pendingEditorRequests.delete(requestId); reject(error); });
  });
}
$("#use-open-files").onclick = async () => {
  if (locked()) return;
  const epoch = state.epoch;
  try {
    const paths = await requestOpenEditorFiles();
    if (locked() || epoch !== state.epoch) return;
    if (!paths.length) return setStatus("No files are currently open in Vauta.");
    addSources(paths);
  } catch (error) { if (!state.closed) statusError("Could not get files open in Vauta.", error); }
};

// A new error waits for the typing pause so an unfinished field such as `{Ar`
// is not flagged mid-word. A visible error updates or clears immediately.
function updateSchemeFeedback(settled = false) {
  const error = filenameSchemeError(schemeInput.value);
  schemeErrorVisible = Boolean(error) && (settled || schemeErrorVisible);
  schemeInput.setAttribute("aria-invalid", String(schemeErrorVisible));
  const message = schemeErrorVisible ? error : "";
  if ($("#scheme-error").textContent !== message) $("#scheme-error").textContent = message;
  $("#scheme-example-row").classList.toggle("hidden", schemeErrorVisible);
  $("#scheme-example").textContent = formatSchemeExample(schemeInput.value);
}
schemeInput.addEventListener("input", () => { if (!locked()) { updateSchemeFeedback(); schedulePreview(PREVIEW_DELAY); } });
document.querySelectorAll("[data-field]").forEach(button => button.addEventListener("click", () => {
  if (locked() || !filenameSchemeFields.includes(button.dataset.field)) return;
  const inserted = insertFilenameSchemeField(schemeInput.value, schemeInput.selectionStart, schemeInput.selectionEnd, button.dataset.field);
  schemeInput.value = inserted.value;
  schemeInput.focus();
  schemeInput.setSelectionRange(inserted.selectionStart, inserted.selectionStart);
  updateSchemeFeedback();
  schedulePreview(PREVIEW_DELAY);
}));

function cancelConfirmation() {
  if (!state.confirming || state.applying) return;
  state.confirming = false;
  state.confirmationPlan = null;
  $("#warning-modal").classList.add("hidden");
  $("#formatter-app").inert = false;
  updateControls();
  $("#rename-files").focus();
}
$("#cancel-warning").onclick = cancelConfirmation;
$("#rename-files").onclick = () => {
  if (!canRename()) return;
  closeContext();
  state.confirming = true;
  state.confirmationPlan = state.preview.planId;
  const label = `Rename ${fileCountText(state.preview.readyCount)}`;
  $("#warning-title").textContent = `${label}?`;
  $("#accept-warning").textContent = label;
  const problems = formatterCounts(state.entries).failed;
  $("#warning-skipped").textContent = `${countText(problems, "problem file")} will be skipped.`;
  $("#warning-skipped").classList.toggle("hidden", !problems);
  $("#formatter-app").inert = true;
  $("#warning-modal").classList.remove("hidden");
  updateControls();
  $("#cancel-warning").focus();
};

$("#accept-warning").onclick = async () => {
  if (!state.confirming || state.applying || !state.preview?.readyCount || state.preview.planId !== state.confirmationPlan) return;
  const planId = state.confirmationPlan;
  state.applying = true;
  state.confirming = false;
  state.confirmationPlan = null;
  $("#warning-modal").classList.add("hidden");
  $("#formatter-app").inert = false;
  updateControls();
  $("#result-scroll").focus();
  setStatus("Renaming files. Keep Vauta open…");
  try {
    const result = await invoke("apply_filename_rename_plan", { planId });
    const renamedByPath = new Map(result.renamed.map(mapping => [mapping.oldPath, mapping]));
    const failedByPath = new Map(result.failed.map(failure => [state.preview.entries[failure.previewIndex]?.sourcePath, failure]));
    state.entries = state.entries.map(entry => {
      const renamed = renamedByPath.get(entry.sourcePath);
      if (renamed) return { ...entry, sourcePath: renamed.newPath, status: "renamed", reason: "" };
      const failed = failedByPath.get(entry.sourcePath);
      return failed ? { ...entry, status: "failed", reason: failed.error } : entry;
    });
    state.preview = null;
    state.completed = true;
    const current = formatterCounts(state.entries);
    setStatus(current.failed ? "Some files were not renamed. Check the problems shown." : "Files renamed successfully.");
    applyFilter(current.failed ? "failed" : "all");
  } catch (error) {
    // Native apply refuses before taking the plan while the main window is
    // importing, so the same preview can be confirmed again afterward.
    if (errorDetails(error) === IMPORT_IN_PROGRESS_ERROR) {
      statusError("Could not rename files.", error);
      return;
    }
    state.preview = null;
    // The single-use plan is consumed even when apply fails. Keep the files
    // available for an explicit retry without offering that plan a second time.
    state.completed = true;
    state.entries = state.entries.map(entry => entry.status === "ready" ? { ...entry, status: "failed", reason: errorDetails(error) } : entry);
    statusError("Could not rename files.", error);
    applyFilter("failed");
  } finally { state.applying = false; updateControls(); }
};
$("#refresh-preview").onclick = () => {
  if (locked() || !state.entries.length) return;
  closeContext();
  if (detailsSource === "row") closeDetails();
  // Discovery problems have no tags to read again; scan their inputs again.
  state.entries = state.entries.map(entry => {
    if (!entry.discoveryProblem) return entry;
    const id = crypto.randomUUID();
    state.pendingInputs.push({ path: entry.sourcePath, id });
    return { ...entry, discoveryProblem: false, status: "pending", reason: "Adding…", proposedFilename: null, incomingId: id };
  });
  schedulePreview();
};
$("#retry-problems").onclick = () => {
  if (locked()) return;
  const failed = state.entries.filter(entry => entry.status === "failed");
  if (!failed.length) return;
  state.epoch++;
  state.entries = [];
  state.pendingInputs = [];
  state.removedPaths.clear();
  state.limitReached = false;
  addSources(failed.map(entry => entry.sourcePath));
};

appWindow.onDragDropEvent(event => {
  document.body.classList.toggle("drop-active", event.payload.type === "over" && !locked());
  if (event.payload.type === "drop" && !locked()) addSources(event.payload.paths || []);
});
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => event.preventDefault());

async function requestFormatterClose() {
  if (state.applying) return setStatus("Wait for renaming to finish before closing this window.");
  try {
    await invoke("close_filename_formatter");
    state.closed = true;
    state.epoch++;
    clearTimeout(previewTimer);
    previewTimer = null;
  } catch (error) { statusError("Could not close Automatic Filename Formatter.", error); }
}
appWindow.onCloseRequested(event => { event.preventDefault(); void requestFormatterClose(); });
function trapFocus(event, controls) {
  if (event.key !== "Tab") return;
  if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1).focus(); }
  else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
}
document.addEventListener("keydown", event => {
  if (!$("#error-details-modal").classList.contains("hidden")) {
    if (event.key === "Escape") { event.preventDefault(); closeDetails(); }
    else trapFocus(event, [$("#error-details-text"), $("#close-error-details")]);
    return;
  }
  if (state.confirming) {
    if (event.key === "Escape") { event.preventDefault(); cancelConfirmation(); }
    else trapFocus(event, [$("#accept-warning"), $("#cancel-warning")]);
    return;
  }
  if (contextPath) {
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); closeContext(true); }
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); $("#remove-context-track").focus(); }
  }
});

// The Theme setting lives in localStorage, which this window shares with the main window.
const systemDarkTheme = window.matchMedia("(prefers-color-scheme: dark)");
function applyStoredTheme() {
  let theme = "auto";
  try {
    theme = resolveTheme(localStorage.getItem("vauta-theme"), localStorage.getItem("vauta-dark-mode"));
  } catch {
    // Keep the automatic theme when storage is unavailable.
  }
  document.documentElement.classList.toggle("dark", isDarkTheme(theme, systemDarkTheme.matches));
}
systemDarkTheme.addEventListener("change", applyStoredTheme);
window.addEventListener("storage", applyStoredTheme);

updateSchemeFeedback(true);
updateControls();
$("#formatter-app").focus({ preventScroll: true });
void installZoomControls({ tauri, document, platform: navigator.platform, onChange: scheduleScrollRender,
  onError: (message, detail) => setStatus(String(message), detail),
}).catch(error => statusError("Zoom controls are unavailable.", error));
