import {
  coverPathsInAction, currentCoverKey, embeddedArtworkKey, originalCoversToPreserve, unreferencedCoverPaths,
} from "./track-state.js";

// Ownership of temporary cover files and the bounded queue that extracts them.
// A temporary path is deleted only when no live track, undo or redo action, or
// active operation references it. main.js owns the session and the render
// scheduling and passes readers for them: getSession() returns the object with
// the current tracks, tracksById, undo and redo, and is read at each use because
// main.js replaces the undo and redo arrays.
export function createCoverStore({ invoke, status, getSession, invalidateCells, scheduleVirtualRender }) {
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
  const TEMP_COVER_CLEANUP_DELAY_MS = 100;
  const MAX_TEMP_COVER_CLEANUP_ATTEMPTS = 3;
  const MAX_TEMP_COVER_CLEANUP_PATHS = 512;
  const MAX_FAILED_TEMP_COVER_CLEANUP = 256;
  let tempCoverCleanupFailureReported = false;
  const CANCELLED_COVER_LOAD = Symbol("cancelled-cover-load");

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
    const { tracks, undo, redo } = getSession();
    const unused = [...unreferencedCoverPaths(ownedCandidates.slice(0, MAX_TEMP_COVER_CLEANUP_PATHS), tracks, undo, redo, activeTempCoverPaths.keys())];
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
            status("Some temporary cover art could not be removed. Vauta will retry cleanup on a later launch.");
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
  function historyActionTouchesDeletingCover(action) {
    return action && [...coverPathsInAction(action)].some(path => inFlightTempCoverCleanup.has(path));
  }
  function cancelQueuedCoverLoad(index) {
    const [task] = coverLoadQueue.splice(index, 1);
    task?.resolve(CANCELLED_COVER_LOAD);
  }
  function cancelStaleCoverPreviewLoads(range) {
    const retainedTrackIds = new Set(getSession().tracks.slice(range.start, range.end).map(track => track.id));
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
  function forgetTrackCoverLoads(trackId) {
    cancelQueuedCoverPreviewForTrack(trackId);
    originalCoverLoadPromises.delete(trackId);
    coverPreviewLoadPromises.delete(trackId);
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
        else { reject(new Error("Too many cover art operations are queued. Wait and try again.")); return; }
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
        const current = getSession().tracksById.get(track.id);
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
      const current = getSession().tracksById.get(track.id);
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
      if (getSession().tracksById.get(track.id) === track && track.sourceRevision === revision && track.path === sourcePath && currentCoverKey(track) === embeddedArtworkKey) {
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

  return {
    queueTempCoverCleanup, registerActiveTempCoverPath, retainActiveTempCoverPath, releaseActiveTempCoverPath,
    historyActionTouchesDeletingCover, cancelStaleCoverPreviewLoads, forgetTrackCoverLoads,
    ensureTrackCover, ensureTrackCoverPreview, preserveOriginalCovers, loadSavedCoverPaths,
  };
}
