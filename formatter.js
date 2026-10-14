import { installZoomControls } from "./zoom.js";
import { errorDetails, errorPresentation, filenameSchemeFields, formatterCounts, formatterEntryMatchesFilter, formatterStatusLabel, formatSchemeExample, insertFilenameSchemeField } from "./track-state.js";

const tauri = window.__TAURI__;
if (!tauri) throw new Error("Rename files from tags must run inside Vauta.");
const { invoke } = tauri.core;
const appWindow = tauri.window.getCurrentWindow();
const $ = selector => document.querySelector(selector);

const ROW_HEIGHT = 54;
const OVERSCAN = 7;
const state = {
  sources: [],
  preview: null,
  filteredEntries: [],
  filter: "all",
  planning: false,
  applying: false,
  activePlanJob: null,
  completed: false,
};

let statusDetail = "";
let detailsOrigin = null;
let detailsSource = null;

function rowDetailsFor(sourcePath) {
  return [...document.querySelectorAll(".row-details")].find(button => button.dataset.detailPath === sourcePath);
}

function closeDetails() {
  $("#error-details-modal").classList.add("hidden");
  $("#error-details-text").textContent = "";
  $("#error-details-file").textContent = "";
  $("#formatter-app").inert = !$("#warning-modal").classList.contains("hidden");
  const origin = detailsOrigin?.dataset.detailPath
    ? rowDetailsFor(detailsOrigin.dataset.detailPath) || detailsOrigin
    : detailsOrigin;
  detailsOrigin = null;
  detailsSource = null;
  if (!$("#formatter-app").inert) {
    if (origin?.isConnected && !origin.disabled && !origin.classList.contains("hidden")) origin.focus();
    else if ($("#result-scroll").offsetParent !== null) $("#result-scroll").focus();
    else $("#formatter-app").focus();
  }
}

function showDetails(detail, origin, source, filename = "") {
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

$("#show-error-details").onclick = () => showDetails(statusDetail, $("#show-error-details"), "status");
$("#close-error-details").onclick = closeDetails;

function statusError(fallback, error) {
  const presentation = errorPresentation(error, fallback);
  setStatus(presentation.message, presentation.detail);
}

function invalidatePreview(message = "Files or folders changed. Review filenames again.") {
  if (!state.preview || state.applying) return;
  state.preview = null;
  state.completed = false;
  $("#rename-files").disabled = true;
  $("#retry-problems").classList.add("hidden");
  setStatus(message);
}

function uniqueSources(paths) {
  const seen = new Set(state.sources);
  for (const path of paths || []) {
    if (typeof path === "string" && path && !seen.has(path)) {
      seen.add(path);
      state.sources.push(path);
    }
  }
}

function updateSourceSummary() {
  const count = state.sources.length;
  $("#source-summary").textContent = count
    ? `${count.toLocaleString()} selected item${count === 1 ? "" : "s"}. Subfolders are included.`
    : "No files or folders selected.";
  $("#clear-sources").disabled = count === 0 || state.planning || state.applying;
}

function addSources(paths, message) {
  const before = state.sources.length;
  uniqueSources(paths);
  updateSourceSummary();
  if (state.sources.length !== before) invalidatePreview();
  setStatus(state.sources.length === before ? "Those files or folders are already selected." : message);
}

async function pickSources(command, description) {
  if (state.planning || state.applying) return;
  try {
    const paths = await invoke(command);
    if (!state.planning && !state.applying && paths?.length) addSources(paths, `Added ${description}.`);
  } catch (error) {
    statusError(`Could not add ${description}.`, error);
  }
}

$("#add-files").onclick = () => { void pickSources("select_audio_files", "audio files"); };
$("#add-folders").onclick = () => { void pickSources("select_directories", "folders"); };
$("#clear-sources").onclick = () => {
  if (state.planning || state.applying) return;
  state.sources = [];
  updateSourceSummary();
  invalidatePreview("File and folder selection cleared.");
};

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
    const timeout = setTimeout(() => {
      pendingEditorRequests.delete(requestId);
      reject(new Error("Vauta did not respond with its open files. Try again."));
    }, 5000);
    pendingEditorRequests.set(requestId, paths => {
      clearTimeout(timeout);
      resolve(paths);
    });
    invoke("request_editor_paths", { requestId }).catch(error => {
      clearTimeout(timeout);
      pendingEditorRequests.delete(requestId);
      reject(error);
    });
  });
}

$("#use-open-files").onclick = async () => {
  if (state.planning || state.applying) return;
  try {
    const paths = await requestOpenEditorFiles();
    if (state.planning || state.applying) return;
    if (!paths.length) return setStatus("No files are currently open in Vauta.");
    addSources(paths, `Added ${paths.length} file${paths.length === 1 ? "" : "s"} currently open in Vauta.`);
  } catch (error) {
    statusError("Could not get files open in Vauta.", error);
  }
};

const schemeInput = $("#filename-scheme");
function updateSchemeExample() {
  $("#scheme-example").textContent = formatSchemeExample(schemeInput.value);
}
schemeInput.addEventListener("input", () => {
  updateSchemeExample();
  invalidatePreview("Filename pattern changed. Review filenames again.");
});
document.querySelectorAll("[data-field]").forEach(button => {
  button.addEventListener("click", () => {
    const field = button.dataset.field;
    if (!filenameSchemeFields.includes(field)) return;
    const inserted = insertFilenameSchemeField(
      schemeInput.value,
      schemeInput.selectionStart,
      schemeInput.selectionEnd,
      field,
    );
    schemeInput.value = inserted.value;
    schemeInput.focus();
    schemeInput.setSelectionRange(inserted.selectionStart, inserted.selectionStart);
    updateSchemeExample();
    invalidatePreview("Filename pattern changed. Review filenames again.");
  });
});

function statusLabel(status) {
  return formatterStatusLabel(status);
}

function entryMatchesFilter(entry) {
  return formatterEntryMatchesFilter(entry, state.filter);
}

function counts() {
  return formatterCounts(state.preview?.entries);
}

function refreshCounts() {
  const current = counts();
  const ready = current.ready + current.renamed;
  $("#count-all").textContent = (state.preview?.entries.length || 0).toLocaleString();
  $("#count-ready").textContent = ready.toLocaleString();
  $("#count-unchanged").textContent = current.unchanged.toLocaleString();
  $("#count-failed").textContent = current.failed.toLocaleString();
  $("#ready-label").textContent = state.completed ? "Renamed" : "Ready";
  $("#copy-report").disabled = current.failed === 0;
  if (state.completed) {
    $("#action-summary").textContent = `${current.renamed.toLocaleString()} renamed · ${current.unchanged.toLocaleString()} unchanged · ${current.failed.toLocaleString()} not renamed`;
  } else {
    $("#action-summary").textContent = `${current.ready.toLocaleString()} ready · ${current.unchanged.toLocaleString()} unchanged · ${current.failed.toLocaleString()} problem${current.failed === 1 ? "" : "s"}`;
  }
}

let renderedEntries = null;
let renderedStart = -1;
let renderedEnd = -1;

function renderRows() {
  const focusedPath = document.activeElement?.dataset?.detailPath;
  const scroll = $("#result-scroll");
  const total = state.filteredEntries.length;
  const start = Math.max(0, Math.floor(scroll.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visible = Math.ceil(scroll.clientHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const end = Math.min(total, start + visible);
  // Layout notifications can arrive between pointer down and up. Keep the
  // controls mounted unless the reviewed data or visible row range changed.
  if (renderedEntries === state.filteredEntries && renderedStart === start && renderedEnd === end) return;
  renderedEntries = state.filteredEntries;
  renderedStart = start;
  renderedEnd = end;
  $("#result-spacer").style.height = `${total * ROW_HEIGHT}px`;
  const container = $("#result-rows");
  container.style.transform = `translateY(${start * ROW_HEIGHT}px)`;
  container.replaceChildren(...state.filteredEntries.slice(start, end).map(entry => {
    const row = document.createElement("div");
    row.className = "result-row";
    row.setAttribute("role", "row");
    row.title = entry.sourcePath;
    const status = document.createElement("span");
    status.className = `result-status status-${entry.status}`;
    status.setAttribute("role", "cell");
    status.textContent = statusLabel(entry.status);
    const current = document.createElement("span");
    current.className = "result-cell filename";
    current.setAttribute("role", "cell");
    current.textContent = entry.currentFilename || entry.sourcePath;
    const proposal = document.createElement("span");
    proposal.className = "result-cell proposal";
    proposal.setAttribute("role", "cell");
    const main = document.createElement("span");
    main.className = entry.proposedFilename ? "filename" : "";
    const guidance = errorDetails(entry.reason).split(": ", 1)[0];
    // Native row reasons include tag and conflict guidance, not just errors.
    const explanation = entry.reason
      ? errorPresentation(entry.reason, guidance.length <= 240 ? guidance : "Could not review this file.")
      : null;
    main.textContent = entry.proposedFilename || explanation?.message || "—";
    proposal.title = explanation?.detail || "";
    proposal.append(main);
    if (entry.reason && entry.proposedFilename) {
      const reason = document.createElement("small");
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
      details.dataset.detailPath = entry.sourcePath;
      details.setAttribute("aria-label", `Details for ${entry.currentFilename || entry.sourcePath}`);
      details.onclick = () => showDetails(explanation.detail, details, "row", entry.sourcePath);
      proposal.append(details);
    }
    row.append(status, current, proposal);
    return row;
  }));
  // Scrolling and resizing rebuild virtual rows. Preserve the focused control
  // by source identity when that file is still mounted.
  if (focusedPath && !$("#formatter-app").inert) {
    const target = rowDetailsFor(focusedPath) || scroll;
    target.focus({ preventScroll: true });
  }
}

function applyFilter(filter = state.filter) {
  state.filter = filter;
  document.querySelectorAll("[data-filter]").forEach(button => {
    button.setAttribute("aria-pressed", String(button.dataset.filter === filter));
  });
  state.filteredEntries = (state.preview?.entries || []).filter(entryMatchesFilter);
  $("#result-scroll").scrollTop = 0;
  renderRows();
}

let scrollRenderFrame = null;
function scheduleScrollRender() {
  if (scrollRenderFrame !== null) return;
  scrollRenderFrame = requestAnimationFrame(() => {
    scrollRenderFrame = null;
    renderRows();
  });
}

$("#result-scroll").addEventListener("scroll", scheduleScrollRender, { passive: true });
new ResizeObserver(renderRows).observe($("#result-scroll"));
document.querySelectorAll("[data-filter]").forEach(button => {
  button.addEventListener("click", () => applyFilter(button.dataset.filter));
});

tauri.event.listen("filename-rename-plan-progress", event => {
  if (event.payload?.jobId !== state.activePlanJob || !event.payload.total) return;
  setStatus(`Reading tags for ${event.payload.completed.toLocaleString()} of ${event.payload.total.toLocaleString()} file${event.payload.total === 1 ? "" : "s"}…`);
});

function setPlanning(planning) {
  state.planning = planning;
  $("#rename-files").disabled = planning || state.applying || !state.preview?.readyCount;
  $("#retry-problems").disabled = planning || state.applying;
  $("#review-names").disabled = planning || state.applying;
  $("#add-files").disabled = planning || state.applying;
  $("#add-folders").disabled = planning || state.applying;
  $("#use-open-files").disabled = planning || state.applying;
  schemeInput.disabled = planning || state.applying;
  document.querySelectorAll("[data-field]").forEach(button => { button.disabled = planning || state.applying; });
  updateSourceSummary();
}

async function reviewNames() {
  if (state.planning || state.applying) return;
  state.activePlanJob = `${Date.now()}-${crypto.randomUUID()}`;
  setPlanning(true);
  setStatus("Scanning folders and reading tags…");
  try {
    const preview = await invoke("plan_filename_renames", {
      paths: state.sources,
      scheme: schemeInput.value,
      jobId: state.activePlanJob,
    });
    state.preview = preview;
    state.completed = false;
    $("#review-empty").classList.add("hidden");
    $("#review-content").classList.remove("hidden");
    $("#rename-files").disabled = preview.readyCount === 0;
    $("#rename-files").textContent = preview.readyCount
      ? `Rename ${preview.readyCount.toLocaleString()} file${preview.readyCount === 1 ? "" : "s"}`
      : "Rename files";
    $("#retry-problems").classList.add("hidden");
    refreshCounts();
    applyFilter(preview.failedCount && !preview.readyCount ? "failed" : "all");
    setStatus(preview.limitReached
      ? "Review stopped at the 50,000-file limit."
      : "Review complete. No files have been changed.");
  } catch (error) {
    state.preview = null;
    $("#rename-files").disabled = true;
    statusError("Could not review filenames.", error);
  } finally {
    state.activePlanJob = null;
    setPlanning(false);
  }
}

$("#review-names").onclick = () => { void reviewNames(); };

function setApplying(applying) {
  state.applying = applying;
  setPlanning(state.planning);
  $("#rename-files").disabled = applying || !state.preview?.readyCount;
  $("#retry-problems").disabled = applying;
}

$("#rename-files").onclick = async () => {
  if (!state.preview?.readyCount || state.planning || state.applying) return;
  setApplying(true);
  setStatus("Renaming files. Keep Vauta open…");
  try {
    const result = await invoke("apply_filename_rename_plan", { planId: state.preview.planId });
    const renamedByPath = new Map(result.renamed.map(mapping => [mapping.oldPath, mapping]));
    const failedByIndex = new Map(result.failed.map(failure => [failure.previewIndex, failure]));
    state.preview.entries = state.preview.entries.map((entry, index) => {
      const renamed = renamedByPath.get(entry.sourcePath);
      if (renamed) return { ...entry, status: "renamed", reason: "" };
      const failed = failedByIndex.get(index);
      if (failed) return { ...entry, status: "failed", reason: failed.error };
      return entry;
    });
    state.completed = true;
    state.preview.readyCount = 0;
    $("#rename-files").disabled = true;
    $("#rename-files").textContent = "Rename complete";
    const current = counts();
    $("#retry-problems").classList.toggle("hidden", current.failed === 0);
    refreshCounts();
    applyFilter(current.failed ? "failed" : "all");
    setStatus(current.failed ? "Some files were not renamed. Review the problems shown." : "Files renamed successfully.");
  } catch (error) {
    state.preview = null;
    $("#rename-files").disabled = true;
    statusError("Could not rename files.", error);
  } finally {
    setApplying(false);
  }
};

$("#retry-problems").onclick = () => {
  if (state.planning || state.applying) return;
  const failedPaths = (state.preview?.entries || [])
    .filter(entry => entry.status === "failed" && entry.sourcePath)
    .map(entry => entry.sourcePath);
  if (!failedPaths.length) return;
  state.sources = [];
  uniqueSources(failedPaths);
  updateSourceSummary();
  state.preview = null;
  state.completed = false;
  $("#retry-problems").classList.add("hidden");
  $("#rename-files").disabled = true;
  setStatus("Problem files selected. Choose Review filenames.");
};

$("#copy-report").onclick = async () => {
  const problems = (state.preview?.entries || []).filter(entry => entry.status === "failed");
  if (!problems.length) return;
  const report = problems.map(entry => `${entry.sourcePath}\t${entry.reason || "Could not rename"}`).join("\n");
  try {
    await invoke("write_text_to_clipboard", { text: report });
    setStatus(`Copied a report for ${problems.length} problem${problems.length === 1 ? "" : "s"}.`);
  } catch (error) {
    statusError("Could not copy the problem report.", error);
  }
};

appWindow.onDragDropEvent(event => {
  document.body.classList.toggle("drop-active", event.payload.type === "over");
  if (event.payload.type === "drop" && !state.planning && !state.applying) {
    addSources(event.payload.paths || [], "Added dropped files or folders.");
  }
});
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => event.preventDefault());

async function requestFormatterClose() {
  if (state.applying) {
    setStatus("Wait for renaming to finish before closing this window.");
    return;
  }
  try {
    await invoke("close_filename_formatter");
  } catch (error) {
    statusError("Could not close the filename formatter.", error);
  }
}

appWindow.onCloseRequested(event => {
  event.preventDefault();
  void requestFormatterClose();
});

$("#cancel-warning").onclick = () => { void requestFormatterClose(); };
$("#accept-warning").onclick = () => {
  $("#warning-modal").classList.add("hidden");
  $("#formatter-app").inert = false;
  $("#add-files").focus();
};
document.addEventListener("keydown", event => {
  if (!$("#error-details-modal").classList.contains("hidden")) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeDetails();
    } else if (event.key === "Tab") {
      const controls = [$("#error-details-text"), $("#close-error-details")];
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    return;
  }
  if (event.key === "Escape" && !$("#warning-modal").classList.contains("hidden")) {
    event.preventDefault();
    void requestFormatterClose();
  }
});

updateSourceSummary();
updateSchemeExample();

void installZoomControls({
  tauri, document, platform: navigator.platform,
  onChange: scheduleScrollRender,
  onError: (message, detail) => setStatus(String(message), detail),
}).catch(error => statusError("Zoom controls are unavailable.", error));
