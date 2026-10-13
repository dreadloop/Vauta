import { installZoomControls } from "./zoom.js";
import { filenameSchemeFields, formatterCounts, formatterEntryMatchesFilter, formatterStatusLabel, formatSchemeExample, insertFilenameSchemeField } from "./track-state.js";

const tauri = window.__TAURI__;
if (!tauri) throw new Error("Automatic Filename Formatter must run inside Vauta.");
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

function setStatus(message) {
  $("#operation-status").textContent = message;
}

function invalidatePreview(message = "Selections changed. Review the names again.") {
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
    ? `${count.toLocaleString()} source selection${count === 1 ? "" : "s"}. Folders will be scanned recursively.`
    : "No files or folders selected.";
  $("#clear-sources").disabled = count === 0 || state.planning || state.applying;
}

function addSources(paths, message) {
  const before = state.sources.length;
  uniqueSources(paths);
  updateSourceSummary();
  if (state.sources.length !== before) invalidatePreview();
  setStatus(state.sources.length === before ? "Those sources are already selected." : message);
}

async function pickSources(command, description) {
  if (state.planning || state.applying) return;
  try {
    const paths = await invoke(command);
    if (!state.planning && !state.applying && paths?.length) addSources(paths, `Added ${description}.`);
  } catch (error) {
    setStatus(`Could not add ${description}: ${error}`);
  }
}

$("#add-files").onclick = () => { void pickSources("select_audio_files", "audio files"); };
$("#add-folders").onclick = () => { void pickSources("select_directories", "folders"); };
$("#clear-sources").onclick = () => {
  if (state.planning || state.applying) return;
  state.sources = [];
  updateSourceSummary();
  invalidatePreview("Sources cleared.");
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
      reject(new Error("Vauta did not return its open files."));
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
    setStatus(`Could not get files open in Vauta: ${error}`);
  }
};

const schemeInput = $("#filename-scheme");
function updateSchemeExample() {
  $("#scheme-example").textContent = formatSchemeExample(schemeInput.value);
}
schemeInput.addEventListener("input", () => {
  updateSchemeExample();
  invalidatePreview("Scheme changed. Review the names again.");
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
    invalidatePreview("Scheme changed. Review the names again.");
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

function renderRows() {
  const scroll = $("#result-scroll");
  const total = state.filteredEntries.length;
  const start = Math.max(0, Math.floor(scroll.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visible = Math.ceil(scroll.clientHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const end = Math.min(total, start + visible);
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
    main.textContent = entry.proposedFilename || entry.reason || "—";
    proposal.append(main);
    if (entry.reason && entry.proposedFilename) {
      const reason = document.createElement("small");
      reason.textContent = entry.reason;
      proposal.append(reason);
    }
    row.append(status, current, proposal);
    return row;
  }));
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
  setStatus(`Reading tags ${event.payload.completed.toLocaleString()} of ${event.payload.total.toLocaleString()}…`);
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
  setStatus("Scanning folders and reading audio metadata…");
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
      ? "Review stopped at Vauta’s 50,000-file safety limit."
      : "Review complete. No files have been changed.");
  } catch (error) {
    state.preview = null;
    $("#rename-files").disabled = true;
    setStatus(`${error}`);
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
  setStatus("Applying the reviewed filenames. Keep Vauta open…");
  try {
    const result = await invoke("apply_filename_rename_plan", { planId: state.preview.planId });
    const renamedByPath = new Map(result.renamed.map(mapping => [mapping.oldPath, mapping]));
    const failedByIndex = new Map(result.failed.map(failure => [failure.previewIndex, failure]));
    state.preview.entries = state.preview.entries.map((entry, index) => {
      const renamed = renamedByPath.get(entry.sourcePath);
      if (renamed) return { ...entry, status: "renamed", reason: "Renamed successfully" };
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
    setStatus(current.failed ? "Finished with problems. Review or retry the files shown." : "Filename formatting finished successfully.");
  } catch (error) {
    state.preview = null;
    $("#rename-files").disabled = true;
    setStatus(`Could not rename files: ${error}`);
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
  setStatus("Problem files are ready to review again.");
};

$("#copy-report").onclick = async () => {
  const problems = (state.preview?.entries || []).filter(entry => entry.status === "failed");
  if (!problems.length) return;
  const report = problems.map(entry => `${entry.sourcePath}\t${entry.reason || "Could not rename"}`).join("\n");
  try {
    await invoke("write_text_to_clipboard", { text: report });
    setStatus(`Copied ${problems.length} problem${problems.length === 1 ? "" : "s"} to the clipboard.`);
  } catch (error) {
    setStatus(`Could not copy the problem report: ${error}`);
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
    setStatus("Wait for filename formatting to finish before closing this window.");
    return;
  }
  try {
    await invoke("close_filename_formatter");
  } catch (error) {
    setStatus(`Could not close the filename formatter: ${error}`);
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
  onError: message => setStatus(String(message)),
}).catch(error => setStatus(`Could not initialize zoom controls: ${error}`));
