import {
  createBoundedSearchIndex, createFieldMaskIndex, fieldMaskIncludes, fillEmptyAction,
  findEmptyFieldMatches, findMatchIndexFromAnchor, findReplaceAction, findTextSpans, findTrackMatches,
  isImeKey, maxFindReplaceUndoBytes, tagFieldDefinitions,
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
    findMatchCase, findEmpty, replaceQuery, replaceLabel, replaceCurrent, replaceAll, replaceRow, toggleReplace,
    closeButton, replaceUndoModal, replaceUndoWarning, cancelReplaceWithoutUndo, confirmReplaceWithoutUndo, grid,
  } = elements;
  const findState = {
    open: false,
    replaceOpen: false,
    emptyFields: false,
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
  function fillBlocked() {
    return findState.emptyFields && (findState.field === "all" || !findState.replacement.trim());
  }
  function updateFindControls() {
    const emptyMode = findState.emptyFields;
    const hasMatches = findState.matches.length > 0;
    findEmpty.setAttribute("aria-pressed", String(emptyMode));
    findQuery.disabled = emptyMode;
    findMatchCase.disabled = emptyMode;
    findPrevious.disabled = !hasMatches;
    findNext.disabled = !hasMatches;
    const blocked = fillBlocked();
    replaceCurrent.disabled = isBusy() || findState.currentIndex < 0 || blocked;
    replaceAll.disabled = isBusy() || !hasMatches || blocked;
    const count = hasMatches ? ` (${findState.matches.length.toLocaleString()})` : "";
    replaceCurrent.querySelector("span").textContent = emptyMode ? "Fill and next" : "Replace and next";
    replaceAll.querySelector("span").textContent = `${emptyMode ? "Fill all" : "Replace all"}${count}`;
    replaceLabel.textContent = emptyMode ? "Fill" : "Replace";
    replaceQuery.placeholder = emptyMode ? "Fill text" : "Replacement text";
    replaceCurrent.setAttribute("title", emptyMode
      ? (findState.field === "all" ? "Choose a field to fill" : "Fill this field and go to the next match")
      : "Replace in this field and go to the next match");
    if (emptyMode && findState.field === "all") replaceAll.setAttribute("title", "Choose a field to fill");
    else replaceAll.removeAttribute("title");
    if (emptyMode) {
      if (!hasMatches) findResults.textContent = "No empty fields";
      else if (findState.currentIndex < 0) findResults.textContent = `${findState.matches.length.toLocaleString()} empty field${findState.matches.length === 1 ? "" : "s"}`;
      else findResults.textContent = `${(findState.currentIndex + 1).toLocaleString()} of ${findState.matches.length.toLocaleString()}`;
    } else if (!findState.query) findResults.textContent = "";
    else if (!hasMatches) findResults.textContent = "No matching fields";
    else if (findState.currentIndex < 0) findResults.textContent = `${findState.matches.length.toLocaleString()} matching field${findState.matches.length === 1 ? "" : "s"}`;
    else findResults.textContent = `${(findState.currentIndex + 1).toLocaleString()} of ${findState.matches.length.toLocaleString()}`;
  }
  // Matched text is wrapped in <mark> so the hit shows inside the cell. Only
  // mounted cells are marked, and a cell is rebuilt only when its value, the
  // query, or Match case changed. `markedCells` remembers what each cell shows.
  const markedCells = new WeakMap();
  const maxMarksPerCell = 32;
  function markCellText(cell, matching, rewritten = false) {
    if (cell.dataset.key === "coverPath") return;
    if (cell.firstElementChild?.classList?.contains("cell-editor")) { markedCells.delete(cell); return; }
    const value = cell.dataset.value ?? "";
    const marking = matching && findState.open && !findState.emptyFields && findState.query;
    const signature = marking ? `${findState.caseSensitive ? 1 : 0}\u0000${findState.query}\u0000${value}` : "";
    const shown = rewritten ? "" : markedCells.get(cell) || "";
    if (signature === shown) return;
    if (!signature) {
      if (shown) cell.textContent = value;
      markedCells.delete(cell);
      return;
    }
    const parts = [];
    let cursor = 0;
    for (const span of findTextSpans(value, findState.query, { caseSensitive: findState.caseSensitive, limit: maxMarksPerCell })) {
      if (span.start > cursor) parts.push(value.slice(cursor, span.start));
      const mark = document.createElement("mark");
      mark.className = "find-text";
      mark.textContent = value.slice(span.start, span.end);
      parts.push(mark);
      cursor = span.end;
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    cell.replaceChildren(...parts);
    markedCells.set(cell, signature);
  }
  function refreshFindHighlights(clear = false) {
    // While Find is closed no highlight classes exist; closeFind performs the
    // single clearing pass, so closed-state renders can skip the traversal.
    if (!findState.open && !clear) return;
    findState.findHighlightsDirty = false;
    // An empty field has no text to mark, so those matches keep a stronger cell fill.
    document.body.classList.toggle("find-empty-fields", findState.open && findState.emptyFields);
    const currentId = findState.open ? currentFindMatchId() : null;
    forEachRenderedCell((cell, trackId, key) => {
      const id = `${trackId}:${key}`;
      const matching = findState.open && fieldMaskIncludes(findState.matchMasks, trackId, key, searchableFields());
      const current = matching && id === currentId;
      cell.classList.toggle("find-match", matching);
      cell.classList.toggle("find-current", current);
      markCellText(cell, matching);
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
    if (!findState.emptyFields && !findState.query) {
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
    findState.matches = findState.emptyFields
      ? findEmptyFieldMatches(state.tracks, { field: findState.field, searchableFields: searchableFields() })
      : findTrackMatches(state.tracks, findState.query, {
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
    if (focus) (open ? replaceQuery : findState.emptyFields ? findEmpty : findQuery).focus();
    updateFindControls();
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
    let focusTarget;
    if (findState.emptyFields) focusTarget = replace ? replaceQuery : findEmpty;
    else focusTarget = replace && findState.query ? replaceQuery : findQuery;
    focusTarget.focus();
    if (focusTarget !== findEmpty) focusTarget.select();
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
    const selected = findState.emptyFields && findState.field === "filename"
      ? "all"
      : searchableFields().includes(findState.field) ? findState.field : "all";
    findField.replaceChildren(
      Object.assign(document.createElement("option"), { value: "all", textContent: "All fields" }),
      ...searchableFields().map(field => Object.assign(document.createElement("option"), {
        value: field,
        textContent: tagFieldDefinitions[field].label,
        disabled: findState.emptyFields && field === "filename",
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
  findEmpty.onclick = () => {
    findState.emptyFields = !findState.emptyFields;
    findState.currentIndex = -1;
    findState.anchor = null;
    rebuildFindFieldOptions();
    refreshFindResults();
    // WebKit does not focus a clicked button, and the query input may now be disabled.
    findEmpty.focus();
  };
  replaceQuery.addEventListener("input", event => {
    findState.replacement = event.target.value;
    if (findState.emptyFields) updateFindControls();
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

  function replacementStatus(plan, emptyMode = findState.emptyFields) {
    const fields = `${plan.fieldCount} field${plan.fieldCount === 1 ? "" : "s"}`;
    const tracks = `${plan.trackCount} track${plan.trackCount === 1 ? "" : "s"}`;
    return emptyMode ? `Filled ${fields} across ${tracks}.` : `Replaced text in ${fields} across ${tracks}.`;
  }
  function noChangeStatus(emptyMode = findState.emptyFields) {
    return emptyMode ? "No empty fields would change." : "No matching fields would change.";
  }
  function applyReplacement(plan, mode, { undoable = true, emptyMode = findState.emptyFields } = {}) {
    if (!plan.fieldCount) {
      if (mode === "current") moveFindMatch(1);
      return status(noChangeStatus(emptyMode));
    }
    if (!applyAction(plan.action, true)) return;
    if (!undoable) clearHistory();
    if (undoable) record(plan.action);
    render();
    if (mode === "current") moveFindMatch(1);
    updateControls();
    status(replacementStatus(plan, emptyMode));
  }
  function requestPlan(plan, mode, emptyMode) {
    if (plan.error) {
      return statusError(emptyMode ? "Could not fill empty fields." : "Could not replace text.", plan.error);
    }
    if (!plan.fieldCount) {
      if (mode === "current") moveFindMatch(1);
      return status(noChangeStatus(emptyMode));
    }
    if (plan.undoBytes <= maxFindReplaceUndoBytes) {
      applyReplacement(plan, mode, { emptyMode });
      return;
    }
    pendingReplacement = { plan, mode, emptyMode };
    const fields = plan.fieldCount.toLocaleString();
    replaceUndoWarning.textContent = emptyMode
      ? `Filling ${fields} fields exceeds the undo limit. `
        + "Continue without undo and clear the undo and redo history, or cancel and shorten the fill. "
        + "Files change only when you save."
      : `Replacing text in ${fields} fields exceeds the undo limit. `
        + "Narrow your search, or continue without undo and clear the undo and redo history. "
        + "Files change only when you save.";
    showModal(replaceUndoModal);
  }
  function requestReplacement(matches, mode) {
    if (isBusy() || !matches.length) return;
    if (findState.emptyFields) {
      if (fillBlocked()) return;
      const plan = fillEmptyAction(state.tracks, matches, findState.replacement, {
        tracksById: state.tracksById,
        searchableFields: searchableFields(),
      });
      requestPlan(plan, mode, true);
      return;
    }
    if (!findState.query) return;
    const plan = findReplaceAction(state.tracks, matches, findState.query, findState.replacement, {
      caseSensitive: findState.caseSensitive,
      tracksById: state.tracksById,
      searchableFields: searchableFields(),
    });
    requestPlan(plan, mode, false);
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
    if (pending) applyReplacement(pending.plan, pending.mode, { undoable: false, emptyMode: pending.emptyMode });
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
    markCellText,
    rebuildFieldOptions: rebuildFindFieldOptions,
    dropUnsearchableField,
    invalidateSearchText: trackId => findSearchIndex.delete(trackId),
  };
}
