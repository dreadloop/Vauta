import { artworkDropScale, artworkImagePath, isSupportedZoomPercent } from "./track-state.js";

// Hover is advisory. The release event always chooses the actual drop target.
export function createArtworkDropPreview({ schedule, cancel, blocked, targetAtPoint, resolvePosition }) {
  let active = false;
  let hasImage = false;
  let position = null;
  let target = null;
  let pending = null;
  let generation = 0;
  let suppressed = false;
  let nativeSession = 0;
  let nativeEnded = false;

  function setTarget(next) {
    if (target !== next) target?.classList.remove("artwork-drop-target");
    target = next;
    // Rendering can strip the class from the same mounted cell.
    target?.classList.add("artwork-drop-target");
  }
  function invalidatePosition() {
    generation++;
    cancel(pending);
    pending = null;
    position = null;
    setTarget(null);
  }
  function refresh() {
    if (blocked()) { invalidatePosition(); return; }
    setTarget(active && hasImage && !suppressed && position ? targetAtPoint(position) : null);
  }
  function schedulePaint() {
    if (blocked()) { invalidatePosition(); return; }
    if (pending !== null) return;
    const revision = generation;
    pending = schedule(() => {
      if (revision !== generation) return;
      pending = null;
      refresh();
    });
  }
  function end() {
    invalidatePosition();
    active = false;
    hasImage = false;
    suppressed = false;
    nativeEnded = true;
  }
  function cancelDrag() {
    const hadDrag = active || hasImage;
    end();
    suppressed = hadDrag;
  }
  function domHover(point) {
    if (suppressed) return;
    active = true;
    position = point;
    schedulePaint();
  }
  function nativeHover({ type, paths, position: point }) {
    if (type === "enter") {
      end();
      active = true;
      hasImage = paths?.some(artworkImagePath) ?? false;
    }
    if (!active || suppressed) return;
    try { position = resolvePosition(point); }
    catch { invalidatePosition(); return; }
    schedulePaint();
  }
  function nativeHint(hint) {
    if (!hint || !Number.isSafeInteger(hint.sessionId) || hint.sessionId <= 0
      || !["enter", "leave", "drop"].includes(hint.phase) || typeof hint.hasImageFile !== "boolean") return false;
    if (hint.sessionId < nativeSession) return false;
    if (hint.sessionId === nativeSession && nativeEnded) {
      if (hint.phase !== "enter") suppressed = false;
      return hint.phase !== "enter";
    }
    if (hint.sessionId > nativeSession) {
      // Preserve DOM hover that arrived before the first hint or after a clean
      // exit. A replacement for a still-live session must discard its pointer.
      if (nativeSession > 0 && !nativeEnded) invalidatePosition();
      if (nativeSession > 0) suppressed = false;
      nativeSession = hint.sessionId;
      nativeEnded = false;
    }
    if (hint.phase !== "enter") { end(); return true; }
    if (suppressed) return false;
    hasImage = hint.hasImageFile;
    schedulePaint();
    return true;
  }
  return { nativeHover, domHover, nativeHint, refresh, scheduleRefresh: schedulePaint, invalidatePosition, end, cancelDrag };
}

export function artworkDropTarget(document, position) {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  const cell = document.elementFromPoint(position.x, position.y)?.closest("td.cell");
  return cell?.dataset.key === "coverPath" ? cell : null;
}

export function resolveArtworkDragCoordinates({ document, navigator, window }, position) {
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

// Routes file drops to artwork or to audio import and feeds the preview. main.js
// keeps the editor state this reads: it passes isBlocked and getSession, and
// owns the temporary cover references, history and rendering that an installed
// cover goes through. isBlocked({ ignoreSaveWaiting: true }) is for a drop that
// the pending-edit queue already admitted; Save then waits for it.
export function installArtworkDrop({
  preview, document, window, navigator, grid, getCurrentWindow, invoke, listenWithRetry,
  status, statusError, addPaths, runPendingEdit, isBlocked, getSession, getTrackStructureVersion,
  registerActiveTempCoverPath, releaseActiveTempCoverPath, preserveOriginalCovers, updateTracks, render,
  previewDropTrackId = () => undefined,
}) {
  // While the cover preview is open, the whole window is its drop target.
  function dropDestination(cellTarget) {
    const previewId = previewDropTrackId();
    if (previewId !== undefined) return { targetId: previewId, previewing: true };
    return { targetId: cellTarget ? getSession().tracks[+cellTarget.dataset.row]?.id : undefined, previewing: false };
  }
  async function applyDroppedPaths(paths, targetId, { previewing = false } = {}) {
    const image = paths.find(artworkImagePath);
    if (targetId !== undefined && image) {
      const path = registerActiveTempCoverPath(await invoke("save_temp_image_from_path", { path: image }));
      let installed = false;
      try {
        const track = getSession().tracksById.get(targetId);
        if (track) {
          await preserveOriginalCovers([track]);
          installed = updateTracks([{ track, values: { coverPath: path, coverChanged: true, dirty: true } }]);
          render();
        }
      } finally {
        releaseActiveTempCoverPath(path, !installed);
      }
    } else if (previewing) {
      status("Drop an image to replace this cover art.");
    } else {
      // An unresolved image destination must never turn into an audio import.
      const audioPaths = paths.filter(path => !artworkImagePath(path));
      if (audioPaths.length) addPaths(audioPaths);
      else if (image) status("Drop the image onto an Art cell.");
    }
  }
  async function handleArtworkDrag(event, updateDragState = true, admitted = false) {
    const blocked = isBlocked();
    const { type, position, paths } = event.payload;
    if (updateDragState) {
      document.body.classList.toggle("drop-active", (type === "enter" || type === "over") && !blocked);
      if (type === "enter" || type === "over") preview.nativeHover(event.payload);
      else preview.end();
    }
    if (type !== "drop" || isBlocked({ ignoreSaveWaiting: admitted })) return;
    try {
      const { targetId, previewing } = dropDestination(artworkDropTarget(document, position));
      await applyDroppedPaths(paths, targetId, { previewing });
    } catch (error) { statusError("Could not use the dropped files.", error); }
  }
  async function resolveArtworkDragPosition(event) {
    return { payload: { ...event.payload, position: resolveArtworkDragCoordinates({ document, navigator, window }, event.payload.position) } };
  }
  const artworkDragListener = async event => {
    const { type } = event.payload;
    if (type === "enter" || type === "over") return handleArtworkDrag(event);
    void handleArtworkDrag({ payload: { type: "leave" } });
    if (type !== "drop" || isBlocked()) return;
    const structureVersion = getTrackStructureVersion();
    const zoomRevision = document.documentElement?.dataset.zoomRevision;
    return runPendingEdit(async () => {
      try {
        const resolved = await resolveArtworkDragPosition(event);
        if (structureVersion !== getTrackStructureVersion()) throw new Error("The track list changed during the drop. Drop the image again.");
        if (zoomRevision !== document.documentElement?.dataset.zoomRevision) throw new Error("Zoom changed during the drop. Drop the image again.");
        await handleArtworkDrag(resolved, false, true);
      } catch (error) { statusError("Could not tell which Art cell the image was dropped on.", error); }
    });
  };
  function handleMacosFileDrop(event) {
    event.preventDefault();
    preview.end();
    document.body.classList.toggle("drop-active", false);
    const files = event.dataTransfer?.files;
    if (!files?.length || files.length > 50_000) {
      if (files?.length) void invoke("read_macos_drop_paths", {fileNames: []}).catch(() => {});
      if (!isBlocked()) status("Drop between 1 and 50,000 local files or folders.");
      return Promise.resolve();
    }
    // The browser supplies the exact drop target in its own coordinate space.
    // Snapshot identity before any native IPC; :hover can disappear at release.
    const cell = event.target?.closest?.("td.cell");
    const { targetId, previewing } = dropDestination(cell?.dataset.key === "coverPath" ? cell : null);
    const fileNames = Array.from(files, file => file.name);
    if (isBlocked()) {
      return invoke("read_macos_drop_paths", {fileNames}).catch(() => {});
    }
    const pathsPromise = invoke("read_macos_drop_paths", {fileNames});
    // Always consume the native snapshot, including when the edit queue is full.
    void pathsPromise.catch(() => {});
    return runPendingEdit(async () => {
      try {
        const paths = await pathsPromise;
        await applyDroppedPaths(paths, targetId, { previewing });
      } catch (error) { statusError("Could not use the dropped files.", error); }
    });
  }
  if (navigator.platform.startsWith("Mac")) {
    void listenWithRetry("artwork-drag-hint", event => {
      if (preview.nativeHint(event.payload) && event.payload.phase !== "enter") {
        document.body.classList.toggle("drop-active", false);
      }
    })
      .catch(error => console.error("Artwork drag preview is unavailable", error));
    const updateMacosDragPreview = event => {
      event.preventDefault();
      document.body.classList.toggle("drop-active", !isBlocked());
      preview.domHover({ x: event.clientX, y: event.clientY });
    };
    document.addEventListener("dragenter", updateMacosDragPreview);
    document.addEventListener("dragover", updateMacosDragPreview);
    document.addEventListener("dragleave", event => {
      // WebKit child transitions can report null relatedTarget and edge coordinates.
      // Clear the pointer here; only the native exit ends image classification.
      if (event.relatedTarget || event.clientX > 0 && event.clientX < window.innerWidth
        && event.clientY > 0 && event.clientY < window.innerHeight) return;
      preview.invalidatePosition();
      document.body.classList.toggle("drop-active", false);
    });
    document.addEventListener("drop", handleMacosFileDrop);
  } else {
    getCurrentWindow().onDragDropEvent(artworkDragListener);
    document.addEventListener("drop", event => event.preventDefault());
  }
  document.addEventListener("dragover", event => event.preventDefault());
  grid.addEventListener("scroll", () => preview.scheduleRefresh(), { passive: true });
  window.addEventListener("resize", () => preview.invalidatePosition());
  function cancelArtworkDragPreview() {
    preview.cancelDrag();
    document.body.classList.toggle("drop-active", false);
  }
  window.addEventListener("blur", cancelArtworkDragPreview);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelArtworkDragPreview(); });
  document.addEventListener("dragend", () => { preview.end(); document.body.classList.toggle("drop-active", false); });
  document.addEventListener("keydown", event => { if (event.key === "Escape") cancelArtworkDragPreview(); }, true);
}
