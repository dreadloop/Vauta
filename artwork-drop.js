import { artworkImagePath } from "./track-state.js";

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
