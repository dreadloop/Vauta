import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import * as model from "../track-state.js";
import { installDialogDismissal } from "../dialogs.js";
import { sourceSection } from "./helpers/source-section.js";
import { coverStoreHarness } from "./helpers/cover-store.js";
import { runMainSlices } from "./helpers/main-slices.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const section = (start, end) => sourceSection(source, start, end);

function embeddedTrack(id, values = {}) {
  const result = {
    id, title: `Title ${id}`, filename: `track-${id}.mp3`, path: `/music/track-${id}.mp3`,
    coverPath: "", coverKey: model.embeddedArtworkKey, hasArtwork: true, ...values,
  };
  result.savedValues = model.savedValues(result);
  return result;
}

test("the undoable cover limit counts only originals that need extraction", () => {
  assert.equal(model.maxUndoableCoverChanges, 200);
  const embedded = count => Array.from({ length: count }, (_, i) => embeddedTrack(i + 1));
  assert.equal(model.planOriginalCoverPreservation(embedded(200)).requiresConfirmation, false);
  const over = model.planOriginalCoverPreservation(embedded(201));
  assert.equal(over.requiresConfirmation, true);
  assert.equal(over.originals.length, 201);

  const noArtwork = Array.from({ length: 300 }, (_, i) => embeddedTrack(1000 + i, { coverPath: "", coverKey: "", hasArtwork: false }));
  const extracted = Array.from({ length: 300 }, (_, i) => embeddedTrack(2000 + i, { coverPath: `/tmp/original-${i}.jpg` }));
  const replaced = Array.from({ length: 300 }, (_, i) => embeddedTrack(3000 + i, { coverPath: `/tmp/new-${i}.jpg`, coverKey: `/tmp/new-${i}.jpg` }));
  const mixed = [...embedded(200), ...noArtwork, ...extracted, ...replaced];
  assert.equal(model.planOriginalCoverPreservation(mixed).requiresConfirmation, false);
  assert.equal(model.planOriginalCoverPreservation([...mixed, embeddedTrack(5000)]).requiresConfirmation, true);

  const duplicated = embedded(150);
  assert.equal(model.planOriginalCoverPreservation([...duplicated, ...duplicated]).originals.length, 150);
});

// Runs the shipped cover-change orchestration with a recording model of the
// parts that need the webview. Real record/clearHistory/updateTracks run on a
// plain history, so tests observe what Undo could later replay.
function harness(tracks, { loadDelay = 0, selection = [], selectCoverArt = async () => null } = {}) {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { textContent: "", onclick: null });
    return elements.get(selector);
  };
  const statuses = [];
  const extracted = [];
  const cleanup = [];
  const modals = [];
  // The real cover store extracts the originals; only its native loads are faked.
  const tracksByPath = new Map(tracks.map(track => [track.path, track]));
  const covers = coverStoreHarness({
    tracks,
    invoke: async (command, args) => {
      assert.equal(command, "load_track_cover");
      const track = tracksByPath.get(args.path);
      extracted.push(track.id);
      if (loadDelay) await new Promise(resolve => setTimeout(resolve, loadDelay));
      return `/tmp/original-${track.id}.jpg`;
    },
  });
  const state = covers.session;
  const context = {
    ...model, state, console,
    $: element,
    status: text => { statuses.push(text); },
    statusError: (fallback, error) => { statuses.push(`${fallback} ${error?.message ?? error}`); },
    showModal: modal => { modals.push(["show", modal]); },
    hideModal: modal => { modals.push(["hide", modal]); },
    coverUndoModal: { name: "cover-undo-modal" },
    pendingCoverConfirmation: null,
    preserveOriginalCovers: covers.store.preserveOriginalCovers,
    targetForTrackId: (id) => state.tracksById.has(id) ? { row: 0 } : null,
    selectedCells: () => selection,
    invoke: command => {
      if (command === "select_cover_art") return selectCoverArt();
      throw new Error(`Unexpected command: ${command}`);
    },
    runPendingEdit: operation => operation(),
    // applyAction touches the DOM, Find index, and byte budget; the cover
    // behavior under test only needs the track patch itself.
    applyAction: (action, forward) => {
      action.changes.forEach(change => model.applyTrackChange(state.tracksById.get(change.id), change, forward));
      return true;
    },
    queueTempCoverCleanup: paths => cleanup.push([...paths]),
    updateHistoryControls() {},
    render() {},
    startupRecoveryBlocked: false,
    savingChanges: false,
    revertingSelection: false,
  };
  vm.createContext(context);
  vm.runInContext(section("function record(action)", "function enforceHistoryBudget()"), context);
  vm.runInContext(section("function clearHistory()", "function applyAction("), context);
  vm.runInContext(section("function updateTracks(", "const COVER_PROGRESS_INTERVAL_MS")
    + section("const COVER_PROGRESS_INTERVAL_MS", "async function revertSelection()"), context);
  vm.runInContext(section("async function clearCellsImpl(", "function toggleCell("), context);
  vm.runInContext(section("async function installCoverImage(", "function pasteText("), context);
  vm.runInContext(section("function pickCover(row)", "function appendTracks("), context);
  context.registerActiveTempCoverPath = path => path;
  const released = [];
  context.releaseActiveTempCoverPath = (...args) => released.push(args);
  const modalOpen = () => context.pendingCoverConfirmation !== null;
  const nextTurn = () => new Promise(resolve => setImmediate(resolve));
  return { context, state, statuses, extracted, cleanup, modals, released, elements, modalOpen, nextTurn };
}

// A regression that opens the confirmation at the cap would otherwise wait forever.
const withinTimeout = promise => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("The operation waited for a confirmation")), 3000).unref())]);
const coverTargets = tracks => tracks.map(track => ({ trackId: track.id, key: "coverPath" }));

test("Clear above the cover limit asks before extracting and Cancel changes nothing", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const priorAction = { type: "patch", changes: [] };
  h.state.undo.push(priorAction);
  const clearing = h.context.clearCellsImpl(coverTargets(tracks));
  await h.nextTurn();

  assert.equal(h.modalOpen(), true);
  assert.equal(h.elements.get("#cover-undo-title").textContent, "Clear cover art on 201 tracks without undo?");
  assert.equal(h.elements.get("#confirm-cover-without-undo").textContent, "Clear without undo");
  assert.match(h.elements.get("#cover-undo-warning").textContent, /cannot be undone/);
  assert.deepEqual(h.extracted, [], "originals must not be extracted before the user answers");

  h.context.settleCoverConfirmation(false);
  await clearing;
  assert.deepEqual(h.extracted, []);
  assert.equal(h.statuses.at(-1), "Nothing was changed.");
  assert.equal(h.state.undo.length, 1, "Cancel keeps the history");
  assert.equal(h.state.undo[0], priorAction);
  for (const track of tracks) {
    assert.equal(track.coverPath, "");
    assert.equal(track.coverKey, model.embeddedArtworkKey);
    assert.notEqual(track.dirty, true);
  }
});

test("confirmed Clear above the limit skips extraction, records no undo, and still saves the clear", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const priorUndo = { type: "patch", changes: [{ id: 1, before: { coverPath: "/tmp/old.jpg", coverKey: "/tmp/old.jpg" }, after: {} }] };
  h.state.undo.push(priorUndo);
  h.state.redo.push(priorUndo);
  // The same action also clears a text cell, which becomes non-undoable too.
  const clearing = h.context.clearCellsImpl([...coverTargets(tracks), { trackId: 1, key: "title" }]);
  await h.nextTurn();
  h.context.settleCoverConfirmation(true);
  await clearing;

  assert.deepEqual(h.extracted, [], "confirmed no-undo clear must not extract originals");
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.state.redo.length, 0);
  assert.deepEqual(h.cleanup[0], ["/tmp/old.jpg"], "history covers are released for cleanup");
  for (const track of tracks) {
    assert.equal(track.coverPath, "");
    assert.equal(track.coverKey, "");
    assert.equal(track.hasArtwork, false);
    assert.equal(track.coverChanged, true);
    assert.equal(track.dirty, true);
    assert.equal(track.dirtyFields.coverPath, true);
    assert.equal(track.savedValues.coverPath, model.embeddedArtworkKey, "saved baseline is untouched");
  }
  assert.equal(tracks[0].title, "");
  assert.equal(h.statuses.at(-1), "Cleared selected values.");
});

test("a no-undo clear releases an already extracted original that no history entry references", async () => {
  const tracks = Array.from({ length: 202 }, (_, i) => embeddedTrack(i + 1, i === 0 ? { coverPath: "/tmp/extracted-1.jpg" } : {}));
  const h = harness(tracks);
  const clearing = h.context.clearCellsImpl(coverTargets(tracks));
  await h.nextTurn();
  h.context.settleCoverConfirmation(true);
  await clearing;
  assert.ok(h.cleanup.some(paths => paths.includes("/tmp/extracted-1.jpg")));
  assert.equal(tracks[0].coverPath, "");
});

test("Clear at the cover limit keeps undo and reports throttled progress", async () => {
  const tracks = Array.from({ length: 200 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks, { loadDelay: 1 });
  await withinTimeout(h.context.clearCellsImpl(coverTargets(tracks)));

  assert.equal(h.modalOpen(), false);
  assert.equal(h.extracted.length, 200);
  assert.equal(h.state.undo.length, 1);
  const progress = h.statuses.filter(text => text.startsWith("Preparing original cover art"));
  assert.equal(progress[0], "Preparing original cover art (0 of 200)…");
  assert.equal(progress.at(-1), "Preparing original cover art (200 of 200)…");
  assert.ok(progress.length < 100, `progress should be throttled, saw ${progress.length} updates`);
  assert.equal(h.statuses.at(-1), "Cleared selected values.");
  // Every undo entry references an original that was actually preserved.
  for (const change of h.state.undo[0].changes) {
    assert.equal(change.before.coverPath, `/tmp/original-${change.id}.jpg`);
  }
  for (const track of tracks) assert.equal(track.dirty, true);
});

test("Clear below the limit with nothing to extract shows no progress", async () => {
  const tracks = [embeddedTrack(1, { coverPath: "/tmp/original-1.jpg" }), embeddedTrack(2, { coverPath: "", coverKey: "", hasArtwork: false })];
  const h = harness(tracks);
  await h.context.clearCellsImpl(coverTargets(tracks));
  assert.deepEqual(h.extracted, []);
  assert.equal(h.statuses.some(text => text.startsWith("Preparing")), false);
  assert.equal(h.state.undo.length, 1);
});

test("Paste above the cover limit asks first; Cancel releases the pasted file and changes nothing", async () => {
  const tracks = Array.from({ length: 250 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const snapshot = { tracks, targets: coverTargets(tracks).map((target, row) => ({ row, key: "coverPath" })) };
  const pasting = h.context.installPastedCover("/tmp/pasted.jpg", snapshot);
  await h.nextTurn();

  assert.equal(h.modalOpen(), true);
  assert.equal(h.elements.get("#cover-undo-title").textContent, "Replace cover art on 250 tracks without undo?");
  assert.equal(h.elements.get("#confirm-cover-without-undo").textContent, "Replace without undo");
  assert.deepEqual(h.extracted, []);
  h.context.settleCoverConfirmation(false);
  await pasting;

  assert.deepEqual(h.released, [["/tmp/pasted.jpg", true]], "uninstalled artwork is released for cleanup");
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.statuses.at(-1), "Nothing was changed.");
  assert.equal(tracks[0].coverPath, "");
});

test("confirmed Paste above the cover limit applies without undo or extraction", async () => {
  const tracks = Array.from({ length: 250 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  h.state.undo.push({ type: "patch", changes: [] });
  const snapshot = { tracks, targets: tracks.map((_, row) => ({ row, key: "coverPath" })) };
  const pasting = h.context.installPastedCover("/tmp/pasted.jpg", snapshot);
  await h.nextTurn();
  h.context.settleCoverConfirmation(true);
  await pasting;

  assert.deepEqual(h.extracted, []);
  assert.equal(h.state.undo.length, 0);
  assert.deepEqual(h.released, [["/tmp/pasted.jpg", false]], "installed artwork stays owned by the tracks");
  for (const track of tracks) {
    assert.equal(track.coverPath, "/tmp/pasted.jpg");
    assert.equal(track.coverChanged, true);
    assert.equal(track.dirty, true);
  }
  assert.equal(h.statuses.at(-1), "Pasted cover art.");
});

test("Paste at the cover limit keeps undo and reports progress", async () => {
  const tracks = Array.from({ length: 200 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const snapshot = { tracks, targets: tracks.map((_, row) => ({ row, key: "coverPath" })) };
  await withinTimeout(h.context.installPastedCover("/tmp/pasted.jpg", snapshot));

  assert.equal(h.modalOpen(), false);
  assert.equal(h.extracted.length, 200);
  assert.equal(h.state.undo.length, 1);
  assert.ok(h.statuses.includes("Preparing original cover art (200 of 200)…"));
  assert.equal(h.statuses.at(-1), "Pasted cover art.");
});

test("the picker applies the chosen image to every selected cover track as one action", async () => {
  const tracks = [embeddedTrack(1), embeddedTrack(2), embeddedTrack(3)];
  const h = harness(tracks, { selection: coverTargets(tracks), selectCoverArt: async () => "/tmp/picked.jpg" });
  await withinTimeout(h.context.pickCover(0));

  assert.deepEqual(h.extracted, [1, 2, 3]);
  assert.equal(h.state.undo.length, 1);
  assert.equal(h.state.undo[0].changes.length, 3);
  for (const track of tracks) {
    assert.equal(track.coverPath, "/tmp/picked.jpg");
    assert.equal(track.coverChanged, true);
    assert.equal(track.dirty, true);
    const change = h.state.undo[0].changes.find(({ id }) => id === track.id);
    assert.equal(change.before.coverPath, `/tmp/original-${track.id}.jpg`);
  }
  assert.deepEqual(h.released, [["/tmp/picked.jpg", false]], "installed artwork stays owned by the tracks");
  assert.equal(h.statuses.at(-1), "Changed cover art on 3 tracks.");
});

test("the picker with one cover cell selected leaves other tracks untouched", async () => {
  const tracks = [embeddedTrack(1), embeddedTrack(2)];
  const h = harness(tracks, {
    selection: [{ trackId: tracks[0].id, key: "coverPath" }],
    selectCoverArt: async () => "/tmp/picked.jpg",
  });
  await h.context.pickCover(0);

  assert.equal(tracks[0].coverPath, "/tmp/picked.jpg");
  assert.equal(tracks[1].coverPath, "");
  assert.deepEqual(h.extracted, [1]);
  assert.equal(h.state.undo.length, 1);
  assert.equal(h.state.undo[0].changes.length, 1);
  assert.deepEqual(h.statuses, [], "a single-cell picker keeps its existing status behavior");
});

test("cancelling the cover picker changes nothing", async () => {
  const tracks = [embeddedTrack(1), embeddedTrack(2)];
  const h = harness(tracks, { selection: coverTargets(tracks), selectCoverArt: async () => null });
  await h.context.pickCover(0);

  assert.deepEqual(h.extracted, []);
  assert.equal(h.state.undo.length, 0);
  assert.deepEqual(h.statuses, []);
  assert.deepEqual(h.released, []);
  for (const track of tracks) {
    assert.equal(track.coverPath, "");
    assert.notEqual(track.dirty, true);
  }
});

test("the picker snapshots selected cover tracks before the dialog opens", async () => {
  const tracks = [embeddedTrack(1), embeddedTrack(2), embeddedTrack(3)];
  const selection = coverTargets(tracks);
  let resolvePick;
  const pick = new Promise(resolve => { resolvePick = resolve; });
  const h = harness(tracks, { selection, selectCoverArt: () => pick });
  const picking = h.context.pickCover(0);
  await h.nextTurn();
  selection.length = 0;
  resolvePick("/tmp/picked.jpg");
  await picking;

  for (const track of tracks) assert.equal(track.coverPath, "/tmp/picked.jpg");
  assert.deepEqual(h.extracted, [1, 2, 3]);
});

test("the picker above the cover limit asks before extracting and Cancel changes nothing", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks, { selection: coverTargets(tracks), selectCoverArt: async () => "/tmp/picked.jpg" });
  const picking = h.context.pickCover(0);
  await h.nextTurn();

  assert.equal(h.modalOpen(), true);
  assert.equal(h.elements.get("#cover-undo-title").textContent, "Replace cover art on 201 tracks without undo?");
  assert.deepEqual(h.extracted, [], "originals must not be extracted before the user answers");
  h.context.settleCoverConfirmation(false);
  await picking;

  assert.deepEqual(h.extracted, []);
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.statuses.at(-1), "Nothing was changed.");
  assert.equal(tracks[0].coverPath, "");
  assert.deepEqual(h.released, [["/tmp/picked.jpg", true]], "uninstalled artwork is released for cleanup");
});

test("confirmed picker above the cover limit applies to all without undo", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks, { selection: coverTargets(tracks), selectCoverArt: async () => "/tmp/picked.jpg" });
  const picking = h.context.pickCover(0);
  await h.nextTurn();
  h.context.settleCoverConfirmation(true);
  await picking;

  assert.deepEqual(h.extracted, []);
  assert.equal(h.state.undo.length, 0);
  assert.equal(h.state.redo.length, 0);
  for (const track of tracks) {
    assert.equal(track.coverPath, "/tmp/picked.jpg");
    assert.equal(track.coverChanged, true);
    assert.equal(track.dirty, true);
  }
  assert.equal(h.statuses.at(-1), "Changed cover art on 201 tracks.");
});

test("the picker skips a selected track removed while it is open", async () => {
  const tracks = [embeddedTrack(1), embeddedTrack(2), embeddedTrack(3)];
  const removed = tracks[1];
  const kept = tracks[2];
  let resolvePick;
  const pick = new Promise(resolve => { resolvePick = resolve; });
  const h = harness(tracks, { selection: coverTargets(tracks), selectCoverArt: () => pick });
  const picking = h.context.pickCover(0);
  await h.nextTurn();
  h.state.tracks.splice(1, 1);
  h.state.tracksById.delete(removed.id);
  resolvePick("/tmp/picked.jpg");
  await picking;

  assert.equal(tracks[0].coverPath, "/tmp/picked.jpg");
  assert.equal(removed.coverPath, "");
  assert.equal(kept.coverPath, "/tmp/picked.jpg");
  assert.deepEqual(h.extracted, [1, 3]);
  assert.deepEqual([...h.state.undo[0].changes.map(({ id }) => id)], [1, 3]);
});

test("the confirmation counts every track whose artwork the action changes", async () => {
  const embedded = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const replaced = Array.from({ length: 300 }, (_, i) => embeddedTrack(1000 + i, { coverPath: `/tmp/new-${i}.jpg`, coverKey: `/tmp/new-${i}.jpg` }));
  const noArtwork = Array.from({ length: 50 }, (_, i) => embeddedTrack(2000 + i, { coverPath: "", coverKey: "", hasArtwork: false }));
  const tracks = [...embedded, ...replaced, ...noArtwork];
  assert.equal(model.planOriginalCoverPreservation(tracks).affected, 501);
  const h = harness(tracks);
  const clearing = h.context.clearCellsImpl(coverTargets(tracks));
  await h.nextTurn();
  assert.equal(h.elements.get("#cover-undo-title").textContent, "Clear cover art on 501 tracks without undo?");
  h.context.settleCoverConfirmation(false);
  await clearing;
});

test("startup recovery cancels an open artwork prompt so waiting edits settle", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const clearing = h.context.clearCellsImpl(coverTargets(tracks));
  await h.nextTurn();
  assert.equal(h.modalOpen(), true);
  Object.assign(h.context, { closePromptOpen: true, modalReturnFocus: {} });
  vm.runInContext(section("function releaseEditorPrompts(", "function artworkDropBlocked("), h.context);
  h.context.releaseEditorPrompts();
  assert.equal(h.modalOpen(), false, "The artwork prompt settles as cancelled");
  assert.equal(h.context.closePromptOpen, false);
  assert.equal(h.context.modalReturnFocus, null);
  await withinTimeout(clearing);
  assert.equal(tracks[0].coverPath, "", "The cancelled edit changes nothing");
  assert.doesNotThrow(() => h.context.releaseEditorPrompts(), "Releasing with no open prompt is harmless");
});

test("a second cover confirmation cannot replace the open one", async () => {
  const tracks = Array.from({ length: 201 }, (_, i) => embeddedTrack(i + 1));
  const h = harness(tracks);
  const first = h.context.clearCellsImpl(coverTargets(tracks));
  await h.nextTurn();
  await h.context.clearCellsImpl(coverTargets(tracks));
  assert.equal(h.modalOpen(), true, "the first confirmation stays open");
  assert.equal(h.statuses.at(-1), "Answer the open cover art question first.");
  h.context.settleCoverConfirmation(false);
  await first;
  assert.equal(h.modalOpen(), false);
});

test("the cover confirmation is an accessible dialog that Cancel focuses first", () => {
  const modal = html.match(/<div id="cover-undo-modal"[\s\S]+?<\/div><\/div><\/div>/)?.[0];
  assert(modal, "cover confirmation dialog is missing");
  assert.match(modal, /class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="cover-undo-title" aria-describedby="cover-undo-warning"/);
  assert.match(modal, /<button id="cancel-cover-without-undo" class="primary" type="button" data-initial-focus>Cancel<\/button>/);
});

test("the cover confirmation settles from Confirm, Cancel, the backdrop, or Escape", () => {
  const settled = [];
  const buttons = new Map();
  let backdropListener;
  let keydownListener;
  const hidden = { value: false };
  const context = {
    $: selector => { if (!buttons.has(selector)) buttons.set(selector, {}); return buttons.get(selector); },
    settleCoverConfirmation: confirmed => settled.push(confirmed),
    coverUndoModal: {
      classList: { contains: name => name === "hidden" && hidden.value },
      addEventListener: (type, callback) => { assert.equal(type, "pointerdown"); backdropListener = callback; },
    },
    document: {
      addEventListener: (type, callback) => { assert.equal(type, "keydown"); keydownListener = callback; },
      querySelectorAll: () => (hidden.value ? [] : [context.coverUndoModal]),
    },
    installDialogDismissal,
  };
  runMainSlices(context, ['$("#confirm-cover-without-undo").onclick =', "const UI_WATCHDOG_MS ="]);

  buttons.get("#confirm-cover-without-undo").onclick();
  buttons.get("#cancel-cover-without-undo").onclick();
  assert.deepEqual(settled, [true, false]);

  settled.length = 0;
  backdropListener({ target: {} });
  assert.deepEqual(settled, [], "a press inside the dialog does not settle it");
  backdropListener({ target: context.coverUndoModal });
  assert.deepEqual(settled, [false], "a press on the backdrop cancels");

  settled.length = 0;
  const press = key => {
    const event = { key, prevented: false, preventDefault() { this.prevented = true; } };
    keydownListener(event);
    return event;
  };
  assert.equal(press("a").prevented, false);
  const escape = press("Escape");
  assert.equal(escape.prevented, true);
  assert.deepEqual(settled, [false]);
  hidden.value = true;
  assert.equal(press("Escape").prevented, false, "Escape is left to other handlers when the dialog is closed");
  assert.deepEqual(settled, [false]);
});
