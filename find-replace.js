import {
  createBoundedSearchIndex, createFieldMaskIndex, fieldMaskIncludes, findMatchIndexFromAnchor, findReplaceAction,
  findTrackMatches, isImeKey, maxFindReplaceUndoBytes, tagFieldDefinitions,
} from "./track-state.js";
import { enabledMenuItems, installMenuKeyboard } from "./menus.js";

// Owns the Find bar, the Find menu, Replace, and the Find state. main.js reads
// `state` (open, matchMasks, findHighlightsDirty) while it renders cells, and
// never writes it. The grid, selection, editing, history, and save stay in
// main.js and arrive as callbacks: forEachRenderedCell visits mounted cells,
// isBusy is true while a save or revert runs, and applyAction and record apply
// and log a replacement patch.
export function installFindReplace({
  document, window, elements, state, isBusy, searchableFields, forEachRenderedCell, targetForTrackId,
  centerRow, revealField, render, applyAction, record, clearHistory, updateControls, status, statusError,
  showModal, hideModal, closeToolsMenu,
}) {
  const {
    findAction, findMenuAction, findMenu, findBar, findQuery, findResults, findPrevious, findNext, findField,
    findMatchCase, replaceQuery, replaceCurrent, replaceAll, replaceRow, toggleReplace, closeButton,
    replaceUndoModal, replaceUndoWarning, cancelReplaceWithoutUndo, confirmReplaceWithoutUndo, grid,
  } = elements;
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
  let findReturnFocus = null;
  let pendingReplacement = null;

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
    replaceCurrent.disabled = isBusy() || findState.currentIndex < 0;
    replaceAll.disabled = isBusy() || !hasMatches;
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
    forEachRenderedCell((cell, trackId, key) => {
      const id = `${trackId}:${key}`;
      const matching = findState.open && fieldMaskIncludes(findState.matchMasks, trackId, key, searchableFields());
      const current = matching && id === currentId;
      cell.classList.toggle("find-match", matching);
      cell.classList.toggle("find-current", current);
      if (current) cell.setAttribute("aria-current", "true");
      else cell.removeAttribute("aria-current");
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
      searchableFields: searchableFields(),
    }, findSearchIndex);
    findState.resultsDirty = false;
    findState.matchMasks = createFieldMaskIndex(findState.matches, searchableFields());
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
      : findMatchIndexFromAnchor(findState.matches, findState.anchor, state.rowsByTrackId, offset, searchableFields());
    setCurrentFindMatch(nextIndex);
    updateFindControls();
    revealCurrentFindMatch();
    const match = currentFindMatch();
    if (match) revealField(match.key);
  }
  function setReplaceOpen(open, { focus = false } = {}) {
    findState.replaceOpen = open;
    if (!open) {
      findState.replacement = "";
      replaceQuery.value = "";
    }
    document.body.classList.toggle("find-replace-open", open);
    replaceRow.classList.toggle("hidden", !open);
    toggleReplace.setAttribute("aria-expanded", String(open));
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
      findAction.setAttribute("aria-expanded", "true");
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
    replaceRow.classList.add("hidden");
    toggleReplace.setAttribute("aria-expanded", "false");
    findBar.setAttribute("aria-label", "Find tracks");
    findBar.classList.add("hidden");
    findAction.setAttribute("aria-expanded", "false");
    refreshFindHighlights(true);
    render();
    const returnFocus = findReturnFocus;
    findReturnFocus = null;
    if (returnFocus?.isConnected) returnFocus.focus();
    else if (state.tracks.length) grid.focus();
    else findAction.focus();
  }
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
  findAction.onclick = () => {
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
    window.requestAnimationFrame(() => {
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

  function rebuildFindFieldOptions() {
    const selected = searchableFields().includes(findState.field) ? findState.field : "all";
    findField.replaceChildren(
      Object.assign(document.createElement("option"), { value: "all", textContent: "All fields" }),
      ...searchableFields().map(field => Object.assign(document.createElement("option"), {
        value: field,
        textContent: tagFieldDefinitions[field].label,
      })),
    );
    findState.field = selected;
    findField.value = selected;
  }
  // A tag layout change can hide the selected field or the anchor's field.
  function dropUnsearchableField() {
    if (!searchableFields().includes(findState.field)) {
      findState.field = "all";
      if (findState.anchor && !searchableFields().includes(findState.anchor.key)) findState.anchor = null;
    }
  }

  closeButton.onclick = closeFind;
  toggleReplace.onclick = () => setReplaceOpen(!findState.replaceOpen, { focus: true });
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
    if (isBusy() || !findState.query || !matches.length) return;
    const plan = findReplaceAction(state.tracks, matches, findState.query, findState.replacement, {
      caseSensitive: findState.caseSensitive,
      tracksById: state.tracksById,
      searchableFields: searchableFields(),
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
    replaceUndoWarning.textContent =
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
  cancelReplaceWithoutUndo.onclick = () => {
    pendingReplacement = null;
    hideModal(replaceUndoModal);
  };
  confirmReplaceWithoutUndo.onclick = () => {
    const pending = pendingReplacement;
    pendingReplacement = null;
    hideModal(replaceUndoModal);
    if (pending) applyReplacement(pending.plan, pending.mode, { undoable: false });
  };
  replaceUndoModal.addEventListener("pointerdown", event => {
    if (event.target === replaceUndoModal) cancelReplaceWithoutUndo.click();
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || replaceUndoModal.classList.contains("hidden")) return;
    event.preventDefault();
    cancelReplaceWithoutUndo.click();
  });

  return {
    state: findState,
    open: openFind,
    closeMenu: closeFindMenu,
    updateControls: updateFindControls,
    refreshResults: refreshFindResults,
    refreshHighlights: refreshFindHighlights,
    currentMatchId: currentFindMatchId,
    rebuildFieldOptions: rebuildFindFieldOptions,
    dropUnsearchableField,
    invalidateSearchText: trackId => findSearchIndex.delete(trackId),
  };
}
