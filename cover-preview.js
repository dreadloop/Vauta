import { currentCoverKey } from "./track-state.js";

// A slow cover load dims the previous image only after this delay, so stepping
// between covers that load at once never flashes a loading state.
const COVER_PREVIEW_PENDING_DELAY_MS = 150;

// The cover preview dialog: one track's full-size cover with its caption,
// stepping between tracks, and replacing or saving the cover. main.js keeps the
// grid, selection, and edits and passes them in as callbacks. isBusy is true
// while a save, a revert, or a filename rename runs. The preview holds a
// reference on the temporary cover it shows until it shows another or closes.
export function installCoverPreview({
  document, window, elements, state, editableFields, isBusy, showModal, hideModal, selectCell, assetUrl,
  ensureTrackCover, retainActiveTempCoverPath, releaseActiveTempCoverPath, runPendingEdit, installCoverImage,
  invoke, status, statusError,
}) {
  const {
    coverPreviewModal, coverPreviewCard, coverPreviewImage, coverPreviewLoading, coverPreviewEmpty,
    coverPreviewEmptyTitle, coverPreviewTitle, coverPreviewMeta, previousCoverPreviewAction, nextCoverPreviewAction,
    replaceCoverPreviewAction, extractCoverPreviewAction, closeCoverPreviewAction, chooseCoverPreviewAction,
  } = elements;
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
    window.clearTimeout(coverPreviewPendingTimer);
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
      coverPreviewPendingTimer = window.setTimeout(() => {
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
    const key = editableFields().includes(coverPreviewSelectionKey) ? coverPreviewSelectionKey : "coverPath";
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
  // Undo and Redo clear the grid selection; the open preview keeps its row selected.
  function restoreCoverPreviewSelection() {
    const track = coverPreviewTrack();
    const row = track ? state.rowsByTrackId.get(track.id) : undefined;
    if (row === undefined || !coverPreviewOpen()) return;
    const key = editableFields().includes(coverPreviewSelectionKey) ? coverPreviewSelectionKey : "coverPath";
    if (!state.selected.hasCell(track.id, key)) selectCell(row, key, false, { focusGrid: false });
  }
  function coverPreviewDropTrackId() {
    return coverPreviewTrackId !== null && coverPreviewIsTopmost() ? coverPreviewTrackId : undefined;
  }
  // Replaces the previewed track's cover only, never the rest of the grid selection.
  function replacePreviewedCover(source) {
    const trackId = coverPreviewTrackId;
    // A drop onto the preview is refused during a filename rename, so Replace and paste are too.
    if (trackId === null || isBusy()) return Promise.resolve();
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
  closeCoverPreviewAction.onclick = closeCoverPreview;
  previousCoverPreviewAction.onclick = () => stepCoverPreview(-1);
  nextCoverPreviewAction.onclick = () => stepCoverPreview(1);
  replaceCoverPreviewAction.onclick = () => { void replacePreviewedCover("pick"); };
  chooseCoverPreviewAction.onclick = () => { void replacePreviewedCover("pick"); };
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

  return {
    previewCoverArt, closeCoverPreview, extractCoverArt, syncCoverPreview, restoreCoverPreviewSelection,
    coverPreviewIsTopmost, coverPreviewDropTrackId,
  };
}
