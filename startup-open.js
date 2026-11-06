import { errorDetails, errorPresentation, maxDeferredOpenPathBytes, recoveryWorkflowLabel } from "./track-state.js";

// Startup recovery and the queue of paths opened by the operating system. They
// share one gate: nothing opens until recovery is clear, and recovery clearing
// is what drains the queue. main.js owns the recovery flag because many editor
// actions read it; this module writes it through setRecoveryBlocked.
export function installStartupOpen({
  invoke, listenWithRetry, document, window, elements, status, statusError, statusText,
  addPaths, scheduleUiCallback, requestClose, maxSessionTracks, trackLoadProgressReady,
  isRecoveryBlocked, setRecoveryBlocked, isFilenameRenameInProgress, cancelArtworkDrag, releaseEditorPrompts,
}) {
  const {
    recovery: startupRecovery, summary: startupRecoverySummary, directory: startupRecoveryDirectory,
    issues: startupRecoveryIssues, retry: retryStartupRecovery, showFiles: showStartupRecoveryFiles,
    copyDetails: copyStartupRecoveryDetails, quit: quitStartupRecovery, closeSave, openDirectory,
  } = elements;
  let startupRecoveryPresented = false;
  let editorStartupActivated = false;
  const deferredOpenPaths = new Set();
  let deferredOpenPathBytes = 0;
  let rejectedOpenPathCount = 0;
  let drainingDeferredOpenPaths = false;
  function enqueueDeferredOpenPaths(paths) {
    let rejected = 0;
    for (const path of paths) {
      if (deferredOpenPaths.has(path)) continue;
      if (typeof path !== "string" || path.length > 32_768 || deferredOpenPaths.size >= maxSessionTracks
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
    if (drainingDeferredOpenPaths || isRecoveryBlocked() || isFilenameRenameInProgress()) return;
    drainingDeferredOpenPaths = true;
    try {
      while (deferredOpenPaths.size && !isRecoveryBlocked() && !isFilenameRenameInProgress()) {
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
      await Promise.all([trackLoadProgressReady, openPathsListenerReady, openPathRejectionsListenerReady]);
      if (isRecoveryBlocked()) return;
      if (!editorStartupActivated) {
        editorStartupActivated = true;
        enqueueDeferredOpenPaths(await invoke("take_pending_open_paths"));
      }
      await drainDeferredOpenPaths();
      if (!isRecoveryBlocked() && !statusText()) status("Ready.");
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
    const blocked = Boolean(statusValue.blocked);
    setRecoveryBlocked(blocked);
    if (blocked) cancelArtworkDrag();
    closeSave.disabled = blocked;
    if (!blocked) {
      document.documentElement.dataset.startupMode = "editor";
      void activateEditorStartup();
      if (startupRecoveryPresented) scheduleUiCallback(() => openDirectory.focus());
      return;
    }
    startupRecoveryPresented = true;
    releaseEditorPrompts();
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
  quitStartupRecovery.onclick = requestClose;
  void listenWithRetry("recovery-required", event => presentStartupRecovery(event.payload))
    .catch(error => statusError("Could not receive recovery updates.", error));
  // theme-init.js reads the recovery status only after the window load event, and
  // module scripts always finish before load, so this listener cannot miss it.
  window.addEventListener("vauta-startup-ready", event => presentStartupRecovery(event.detail), { once: true });
  return { drainDeferredOpenPaths };
}
