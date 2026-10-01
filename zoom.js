import { isSupportedZoomPercent, newerZoomSnapshot, zoomShortcutAction } from "./track-state.js";

// Native state is authoritative; revisions make event/IPC races harmless.
// One IPC request per window is active, with a bounded FIFO for rapid input.
export async function installZoomControls({ tauri, document, platform, control = null, onChange = () => {}, onError = console.error }) {
  let current = null;
  let running = false;
  const pending = [];
  const reconcile = snapshot => {
    const next = newerZoomSnapshot(current, snapshot);
    if (next === current) return;
    current = next;
    document.documentElement.dataset.zoomPercent = String(next.percent);
    document.documentElement.dataset.zoomRevision = String(next.revision);
    if (control) { control.value = String(next.percent); control.disabled = false; }
    onChange(next.percent);
    if (next.warning) onError(next.warning);
    if (platform.startsWith("Mac") && next.nativeShortcuts === false && next.revision === 0) {
      onError("Native zoom menu is unavailable. Use Settings or Cmd−/=/0 to change zoom.");
    }
  };
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (pending.length) {
        const action = pending.shift();
        try {
          const snapshot = action === "in" || action === "out"
            ? await tauri.core.invoke("step_zoom", { direction: action === "in" ? 1 : -1 })
            : await tauri.core.invoke("set_zoom", { percent: action === "reset" ? 100 : action });
          reconcile(snapshot);
        } catch (error) {
          if (control && current) control.value = String(current.percent);
          onError(`Could not change zoom: ${error}`);
        }
      }
    } finally { running = false; }
  };
  const request = action => {
    if (pending.length >= 32) { onError("Zoom changes are still pending. Please try again shortly."); return; }
    pending.push(action);
    void drain();
  };
  if (control) control.disabled = true;
  let unlistenChanged;
  let unlistenError;
  try {
    unlistenChanged = await tauri.event.listen("zoom-changed", event => reconcile(event.payload));
    unlistenError = await tauri.event.listen("zoom-error", event => onError(event.payload));
    reconcile(await tauri.core.invoke("get_zoom"));
  } catch (error) {
    unlistenChanged?.(); unlistenError?.();
    if (control) control.disabled = true;
    delete document.documentElement.dataset.zoomPercent;
    delete document.documentElement.dataset.zoomRevision;
    throw error;
  }
  document.addEventListener("keydown", event => {
    const action = zoomShortcutAction(event, platform.startsWith("Mac"), current?.nativeShortcuts !== false);
    if (!action) return;
    event.preventDefault();
    request(action);
  }, true);
  control?.addEventListener("change", () => {
    const percent = Number(control.value);
    if (!isSupportedZoomPercent(percent)) {
      if (current) control.value = String(current.percent);
      onError("Zoom must be 80–150% in steps of 10%.");
      return;
    }
    request(percent);
  });
}
