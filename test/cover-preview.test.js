import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runMainSlices } from "./helpers/main-slices.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function classes(initial = []) {
  const set = new Set(initial);
  return {
    add: name => set.add(name), remove: name => set.delete(name), contains: name => set.has(name),
    toggle: (name, force = !set.has(name)) => (force ? set.add(name) : set.delete(name)),
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function previewHarness({ cover = "/tmp/cover.jpg", ensure = async () => "/tmp/loaded.jpg", destination = "/Users/x/cover.jpg", invokeError = null, tracks = null } = {}) {
  const log = [];
  const handlers = {};
  const timers = [];
  const modalClasses = classes(["hidden"]);
  const element = (initial = []) => ({ classList: classes(initial), textContent: "", disabled: false, onclick: null });
  const image = {
    classList: classes(["hidden"]), src: "", alt: "",
    removeAttribute: name => { log.push(`image.removeAttribute:${name}`); image.src = ""; },
  };
  const modal = { classList: modalClasses, addEventListener: (type, callback) => { handlers[type === "pointerdown" ? "modalPointerDown" : `modal.${type}`] = callback; } };
  const elements = {
    card: element(), loading: element(), empty: element(["hidden"]), emptyTitle: element(), title: element(), meta: element(),
    previous: element(), next: element(), replace: element(), extract: element(), close: element(), choose: element(),
  };
  const list = tracks || [{ id: 1, hasArtwork: true, coverPath: cover, album: "Album", artist: "Artist", title: "Song", filename: "a.mp3" }];
  const state = {
    tracks: list,
    tracksById: new Map(list.map(track => [track.id, track])),
    rowsByTrackId: new Map(list.map((track, row) => [track.id, row])),
    selected: { hasCell: () => false },
  };
  let otherModalOpen = false;
  const context = {
    state, editable: ["coverPath", "title", "artist"],
    coverPreviewModal: modal, coverPreviewCard: elements.card, coverPreviewImage: image, coverPreviewLoading: elements.loading,
    coverPreviewEmpty: elements.empty, coverPreviewEmptyTitle: elements.emptyTitle, coverPreviewTitle: elements.title,
    coverPreviewMeta: elements.meta, previousCoverPreviewAction: elements.previous, nextCoverPreviewAction: elements.next,
    replaceCoverPreviewAction: elements.replace, extractCoverPreviewAction: elements.extract,
    savingChanges: false, revertingSelection: false, filenameRenameInProgress: false,
    $: selector => {
      if (selector === "#close-cover-preview") return elements.close;
      if (selector === "#choose-cover-preview") return elements.choose;
      throw new Error(selector);
    },
    document: {
      addEventListener: (type, callback) => { handlers[`document.${type}`] = callback; },
      querySelector: selector => (selector === ".modal:not(.hidden):not(#cover-preview-modal)" && otherModalOpen ? {} : null),
    },
    setTimeout: callback => { timers.push(callback); return timers.length; },
    clearTimeout: () => {},
    currentCoverKey: track => track.coverKey ?? track.coverPath ?? "",
    showModal: target => { modalClasses.remove("hidden"); log.push("showModal"); return target; },
    hideModal: () => { modalClasses.add("hidden"); log.push("hideModal"); },
    selectCell: (row, key, additive, options) => log.push(`select:${row}:${key}:${additive}:${JSON.stringify(options)}`),
    ensureTrackCover: async track => { log.push(`ensure:${track.id}`); return ensure(track); },
    retainActiveTempCoverPath: pathValue => { log.push(`retain:${pathValue}`); return true; },
    releaseActiveTempCoverPath: (pathValue, deleteFile) => log.push(`release:${pathValue}:${deleteFile}`),
    assetUrl: pathValue => `asset://${pathValue}`,
    runPendingEdit: operation => { log.push("pending"); return Promise.resolve(operation()); },
    installCoverImage: async (pathValue, coverTracks, options) => log.push(`install:${pathValue}:${coverTracks.map(track => track.id)}:${options.successStatus}`),
    invoke: async (command, args) => {
      log.push(`invoke:${command}${args ? `:${args.sourcePath}` : ""}`);
      if (invokeError) throw invokeError;
      if (command === "select_cover_art") return "/tmp/picked.jpg";
      if (command === "paste_cover_art_from_clipboard") return "/tmp/pasted.jpg";
      return destination;
    },
    status: text => log.push(`status:${text}`),
    statusError: (text, error) => log.push(`error:${text}:${error.message}`),
  };
  runMainSlices(context, ["const COVER_PREVIEW_PENDING_DELAY_MS", '$("#clear-tag").onclick =']);
  const track = (values = {}) => {
    const value = { ...list[0], ...values };
    state.tracks[state.rowsByTrackId.get(value.id) ?? 0] = value;
    state.tracksById.set(value.id, value);
    return value;
  };
  const key = (name, init = {}) => ({ key: name, defaultPrevented: false, repeat: false, prevented: false, preventDefault() { this.prevented = true; }, ...init });
  const press = (name, init) => { const event = key(name, init); handlers["document.keydown"](event); return event; };
  return { context, log, handlers, timers, modal, image, state, ...elements, extractButton: elements.extract, closeButton: elements.close, track, press, setOtherModal: open => { otherModalOpen = open; } };
}

function albumTracks() {
  return [
    { id: 11, hasArtwork: true, coverPath: "/tmp/one.jpg", title: "One", artist: "Artist", album: "First", filename: "1.mp3" },
    { id: 12, hasArtwork: false, coverPath: "", title: "", artist: "", album: "", filename: "2.mp3" },
    { id: 13, hasArtwork: true, coverPath: "/tmp/three.jpg", title: "Three", artist: "Other", album: "Second", filename: "3.mp3" },
  ];
}

test("the cover preview has a caption, step arrows, Replace, and Save cover art, and fits the window", async () => {
  const [html, styles] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "styles.css"), "utf8"),
  ]);

  assert.match(html, /data-action="preview"[^>]*>[\s\S]*?<span data-label>Preview<\/span>[\s\S]*?<kbd data-shortcut="preview"><\/kbd><\/button>/);
  assert.match(html, /data-action="extract-cover"[\s\S]+?Save cover art…[\s\S]+?data-action="remove"/);
  assert.match(html, /id="cover-preview-modal"[\s\S]+?aria-label="Cover art preview"/);
  assert.match(html, /id="previous-cover-preview"[^>]*aria-label="Previous track"[\s\S]+?id="cover-preview-card"[^>]*tabindex="-1" data-initial-focus[\s\S]+?id="next-cover-preview"[^>]*aria-label="Next track"/);
  assert.match(html, /id="close-cover-preview"[^>]*aria-label="Close cover art preview"/);
  assert.match(html, /id="replace-cover-preview"[^>]*title="Replace cover art…"[^>]*aria-label="Replace cover art…"/);
  assert.match(html, /id="extract-cover-preview"[^>]*title="Save cover art…"[^>]*aria-label="Save cover art…"[^>]*disabled/);
  assert.match(html, /id="cover-preview-empty"[\s\S]+?No cover art[\s\S]+?id="choose-cover-preview"[^>]*>Choose image…</);
  assert.match(html, /<figcaption id="cover-preview-caption"[^>]*aria-live="polite"><span id="cover-preview-title"[^>]*><\/span><span id="cover-preview-meta"[^>]*><\/span><\/figcaption>/);
  assert.match(styles, /\.cover-preview-card \{[^}]*width:\s*var\(--cover-preview-size\);[^}]*height:\s*var\(--cover-preview-size\);/);
  assert.match(styles, /--cover-preview-size:\s*min\(80vmin, calc\(100vh - 150px\), calc\(100vw - 150px\)\);/);
  assert.match(styles, /\.cover-preview-image \{[^}]*object-fit:\s*contain;/);
  assert.match(styles, /:is\(\.cover-preview-close, \.cover-preview-action, \.cover-preview-step\) svg \{[^}]*width:\s*var\(--icon-size\);[^}]*height:\s*var\(--icon-size\);[^}]*fill:\s*none;[^}]*stroke:\s*currentColor;/);
});

test("the preview loads the track's cover, shows it, and enables Save cover art", async () => {
  const { context, log, image, loading, extractButton, modal, title, meta, track } = previewHarness({ cover: "" });
  await context.previewCoverArt(track({ coverPath: "" }));
  assert.deepEqual(log, ["showModal", "image.removeAttribute:src", "ensure:1", "retain:/tmp/loaded.jpg"]);
  assert.equal(image.src, "asset:///tmp/loaded.jpg");
  assert.equal(image.alt, "Cover art for Album");
  assert.equal(title.textContent, "Song");
  assert.equal(meta.textContent, "Artist · Album");
  assert.equal(extractButton.disabled, false);
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(image.classList.contains("hidden"), true, "the image stays hidden until it loads");
  assert.equal(loading.classList.contains("hidden"), false);
  image.onload();
  assert.equal(image.classList.contains("hidden"), false);
  assert.equal(loading.classList.contains("hidden"), true);
});

test("the preview uses the track's own cover without loading another, and captions with the filename when untitled", async () => {
  const { context, log, image, title, meta, track } = previewHarness();
  await context.previewCoverArt(track({ album: "", title: "", artist: "" }));
  assert.ok(!log.some(entry => entry.startsWith("ensure:")));
  assert.equal(image.src, "asset:///tmp/cover.jpg");
  assert.equal(image.alt, "Cover art for a.mp3");
  assert.equal(title.textContent, "a.mp3");
  assert.equal(meta.textContent, "");
});

test("a track without art opens to an empty preview that still offers a replacement", async () => {
  const { context, log, image, loading, empty, emptyTitle, extractButton, modal, replace, track } = previewHarness();
  await context.previewCoverArt(track({ hasArtwork: false, coverPath: "" }));
  assert.equal(modal.classList.contains("hidden"), false);
  assert.ok(!log.some(entry => entry.startsWith("ensure:") || entry.startsWith("retain:")));
  assert.equal(empty.classList.contains("hidden"), false);
  assert.equal(emptyTitle.textContent, "No cover art");
  assert.equal(image.classList.contains("hidden"), true);
  assert.equal(loading.classList.contains("hidden"), true);
  assert.equal(extractButton.disabled, true);
  assert.equal(replace.disabled, false);
});

test("a cover that cannot be loaded or displayed says so in the open preview", async () => {
  const missing = previewHarness({ cover: "", ensure: async () => null });
  await missing.context.previewCoverArt(missing.track({ coverPath: "" }));
  assert.equal(missing.modal.classList.contains("hidden"), false, "stepping through tracks is not interrupted");
  assert.equal(missing.emptyTitle.textContent, "Cover art could not be loaded");
  assert.equal(missing.extractButton.disabled, true);

  const broken = previewHarness();
  await broken.context.previewCoverArt(broken.track());
  broken.image.onerror();
  assert.equal(broken.empty.classList.contains("hidden"), false);
  assert.equal(broken.emptyTitle.textContent, "Cover art could not be displayed");
  assert.equal(broken.extractButton.disabled, true);
});

test("a stale preview response does not replace a newer preview or reopen a closed one", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const { context, log, image, track } = previewHarness({ cover: "", ensure: () => slow });
  const stale = context.previewCoverArt(track({ coverPath: "" }));
  context.closeCoverPreview();
  release("/tmp/late.jpg");
  await stale;
  assert.equal(image.src, "");
  assert.ok(!log.includes("retain:/tmp/late.jpg"));
});

test("the cover preview closes from its button, backdrop, Escape, or Space", async () => {
  const { context, handlers, closeButton, modal, track, press, setOtherModal } = previewHarness();
  const open = async () => { await context.previewCoverArt(track()); assert.equal(modal.classList.contains("hidden"), false); };

  await open();
  closeButton.onclick();
  assert.equal(modal.classList.contains("hidden"), true);

  await open();
  handlers.modalPointerDown({ target: { classList: classes() } });
  assert.equal(modal.classList.contains("hidden"), false, "a press inside the card keeps the preview open");
  handlers.modalPointerDown({ target: modal });
  assert.equal(modal.classList.contains("hidden"), true);

  await open();
  handlers.modalPointerDown({ target: { classList: classes(["cover-preview-stage"]) } });
  assert.equal(modal.classList.contains("hidden"), true, "the empty space beside the card is backdrop too");

  await open();
  const other = press("a");
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(other.prevented, false);
  assert.equal(press("Escape").prevented, true);
  assert.equal(modal.classList.contains("hidden"), true);

  await open();
  assert.equal(press(" ", { target: { matches: () => true } }).prevented, false, "Space activates a preview button the keyboard is on");
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(press(" ", { defaultPrevented: true }).prevented, false, "the Space that opened the preview does not close it");
  assert.equal(modal.classList.contains("hidden"), false);
  const buttonPress = { target: { closest: selector => (selector === "button" ? {} : null) }, prevented: false, preventDefault() { this.prevented = true; } };
  handlers["modal.mousedown"](buttonPress);
  assert.equal(buttonPress.prevented, true, "a clicked button does not take focus from the card, so Space still closes");
  const cardPress = { target: { closest: () => null }, prevented: false, preventDefault() { this.prevented = true; } };
  handlers["modal.mousedown"](cardPress);
  assert.equal(cardPress.prevented, false);
  setOtherModal(true);
  assert.equal(press("Escape").prevented, false, "a dialog over the preview handles its own keys");
  setOtherModal(false);
  assert.equal(press(" ", { target: { matches: () => false } }).prevented, true);
  assert.equal(modal.classList.contains("hidden"), true);

  assert.equal(press("Escape").prevented, false, "Escape is left to other handlers when the preview is closed");
});

test("closing the preview clears the image, releases its temporary cover, and disables Save cover art", async () => {
  const { context, log, image, extractButton, closeButton, track } = previewHarness({ cover: "" });
  await context.previewCoverArt(track({ coverPath: "" }));
  log.length = 0;
  closeButton.onclick();
  assert.deepEqual(log, ["image.removeAttribute:src", "release:/tmp/loaded.jpg:undefined", "hideModal"]);
  assert.equal(image.src, "");
  assert.equal(extractButton.disabled, true);
});

test("Save cover art in the preview extracts the previewed file", async () => {
  const { context, log, extractButton, track } = previewHarness({ cover: "" });
  await context.previewCoverArt(track({ coverPath: "" }));
  log.length = 0;
  extractButton.onclick();
  await flush();
  assert.deepEqual(log, ["retain:/tmp/loaded.jpg", "invoke:extract_cover_art:/tmp/loaded.jpg", "status:Saved cover art.", "release:/tmp/loaded.jpg:false"]);
});

test("arrow keys and the side arrows step through tracks and move the grid selection with the preview", async () => {
  const h = previewHarness({ tracks: albumTracks() });
  await h.context.previewCoverArt(h.state.tracks[0], { selectionKey: "title" });
  assert.equal(h.previous.disabled, true);
  assert.equal(h.next.disabled, false);
  h.image.onload();
  h.log.length = 0;

  assert.equal(h.press("ArrowDown").prevented, true);
  await flush();
  assert.equal(h.log[0], 'select:1:title:false:{"revealHorizontally":true,"focusGrid":false}', "the selection keeps its column and focus stays in the preview");
  assert.equal(h.title.textContent, "2.mp3");
  assert.equal(h.emptyTitle.textContent, "No cover art");

  h.press("ArrowRight");
  await flush();
  assert.equal(h.title.textContent, "Three");
  assert.equal(h.meta.textContent, "Other · Second");
  assert.equal(h.next.disabled, true);
  h.log.length = 0;
  h.press("ArrowDown");
  h.next.onclick();
  await flush();
  assert.deepEqual(h.log, [], "the last track does not step further");

  h.press("ArrowUp");
  h.press("ArrowLeft");
  await flush();
  assert.equal(h.title.textContent, "One");
  h.next.onclick();
  await flush();
  assert.equal(h.title.textContent, "2.mp3");
  h.previous.onclick();
  await flush();
  assert.equal(h.title.textContent, "One");
});

test("stepping keeps the shown cover until the next one loads and dims it only when loading is slow", async () => {
  let release;
  const h = previewHarness({ tracks: albumTracks().map(track => ({ ...track, hasArtwork: true, coverPath: "" })), ensure: () => new Promise(resolve => { release = resolve; }) });
  const opening = h.context.previewCoverArt(h.state.tracks[0]);
  release("/tmp/one.jpg");
  await opening;
  h.image.onload();
  h.log.length = 0;

  h.press("ArrowDown");
  await flush();
  assert.ok(!h.log.includes("image.removeAttribute:src"), "the previous cover stays on screen");
  assert.equal(h.image.classList.contains("hidden"), false);
  assert.equal(h.card.classList.contains("pending"), false);
  h.timers.at(-1)();
  assert.equal(h.card.classList.contains("pending"), true, "a slow load dims the previous cover");
  release("/tmp/two.jpg");
  await flush();
  h.image.onload();
  assert.equal(h.card.classList.contains("pending"), false);
  assert.equal(h.image.src, "asset:///tmp/two.jpg");
});

test("Replace and paste in the preview change only the previewed track's cover", async () => {
  const h = previewHarness({ tracks: albumTracks() });
  await h.context.previewCoverArt(h.state.tracks[2]);
  h.log.length = 0;
  h.replace.onclick();
  await flush();
  assert.deepEqual(h.log, ["pending", "invoke:select_cover_art", "install:/tmp/picked.jpg:13:"]);

  h.log.length = 0;
  h.choose.onclick();
  await flush();
  assert.equal(h.log.at(-1), "install:/tmp/picked.jpg:13:");

  h.log.length = 0;
  const paste = { prevented: false, preventDefault() { this.prevented = true; } };
  h.handlers["document.paste"](paste);
  await flush();
  assert.equal(paste.prevented, true);
  assert.deepEqual(h.log, ["pending", "status:Processing pasted artwork…", "invoke:paste_cover_art_from_clipboard", "install:/tmp/pasted.jpg:13:Pasted cover art."]);

  for (const blocker of ["savingChanges", "revertingSelection", "filenameRenameInProgress"]) {
    h.context[blocker] = true;
    h.log.length = 0;
    h.replace.onclick();
    await flush();
    assert.deepEqual(h.log, [], `${blocker} blocks a replacement`);
    h.context[blocker] = false;
  }

  h.context.closeCoverPreview();
  const closedPaste = { prevented: false, preventDefault() { this.prevented = true; } };
  h.handlers["document.paste"](closedPaste);
  assert.equal(closedPaste.prevented, false, "the grid handles paste when the preview is closed");
});

test("a failed or cancelled replacement in the preview reports only what happened", async () => {
  const failed = previewHarness({ invokeError: new Error("not an image") });
  await failed.context.previewCoverArt(failed.track());
  failed.log.length = 0;
  failed.handlers["document.paste"]({ preventDefault() {} });
  await flush();
  assert.equal(failed.log.at(-1), "error:Could not paste cover art.:not an image");

  const cancelled = previewHarness();
  cancelled.context.invoke = async () => null;
  await cancelled.context.previewCoverArt(cancelled.track());
  cancelled.log.length = 0;
  cancelled.replace.onclick();
  await flush();
  assert.deepEqual(cancelled.log, ["pending"]);
});

test("the open preview follows cover changes, closes when its track is removed, and takes drops", async () => {
  const h = previewHarness({ tracks: albumTracks() });
  assert.equal(h.context.coverPreviewDropTrackId(), undefined);
  await h.context.previewCoverArt(h.state.tracks[0]);
  h.image.onload();
  assert.equal(h.context.coverPreviewDropTrackId(), 11);
  h.log.length = 0;

  h.context.syncCoverPreview();
  assert.deepEqual(h.log, [], "a render with no cover change leaves the preview alone");

  const replaced = { ...h.state.tracks[0], coverPath: "/tmp/new.jpg", title: "One (Remastered)" };
  h.state.tracks[0] = replaced;
  h.state.tracksById.set(11, replaced);
  h.context.syncCoverPreview();
  await flush();
  assert.equal(h.image.src, "asset:///tmp/new.jpg");
  assert.equal(h.title.textContent, "One (Remastered)");
  assert.ok(h.log.includes("release:/tmp/one.jpg:undefined"));

  h.setOtherModal(true);
  assert.equal(h.context.coverPreviewDropTrackId(), undefined, "a dialog over the preview is not a drop target");
  h.setOtherModal(false);

  h.state.tracksById.delete(11);
  h.context.syncCoverPreview();
  assert.equal(h.modal.classList.contains("hidden"), true);
  assert.equal(h.context.coverPreviewDropTrackId(), undefined);
});

test("Undo in the preview keeps the previewed row selected", async () => {
  const h = previewHarness({ tracks: albumTracks() });
  await h.context.previewCoverArt(h.state.tracks[2], { selectionKey: "artist" });
  h.log.length = 0;
  h.context.restoreCoverPreviewSelection();
  assert.deepEqual(h.log, ['select:2:artist:false:{"focusGrid":false}']);
  h.log.length = 0;
  h.state.selected.hasCell = (id, key) => id === 13 && key === "artist";
  h.context.restoreCoverPreviewSelection();
  assert.deepEqual(h.log, []);
});

test("cover art extraction shares the current full-quality artwork path", async () => {
  const [native, nativeRoot] = await Promise.all([
    readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);

  assert.match(native, /fn extract_cover_art\(\s*window: tauri::WebviewWindow,\s*source_path: String,?\s*\)/);
  assert.match(native, /set_file_name\(format!\("cover\.\{extension\}"\)\)/);
  assert.match(native, /add_filter\(filter_name, &\[extension\]\)/);
  assert.match(nativeRoot, /artwork::select_cover_art,\s*artwork::extract_cover_art,/);
});

test("extracting cover art saves the track's own file, or loads the cover first", async () => {
  const own = previewHarness();
  await own.context.extractCoverArt(own.track());
  assert.deepEqual(own.log, ["retain:/tmp/cover.jpg", "invoke:extract_cover_art:/tmp/cover.jpg", "status:Saved cover art.", "release:/tmp/cover.jpg:false"]);

  const loaded = previewHarness({ cover: "" });
  await loaded.context.extractCoverArt(loaded.track({ coverPath: "" }));
  assert.deepEqual(loaded.log.slice(0, 3), ["ensure:1", "retain:/tmp/loaded.jpg", "invoke:extract_cover_art:/tmp/loaded.jpg"]);

  const existing = previewHarness();
  await existing.context.extractCoverArt(existing.track(), "/tmp/previewed.jpg");
  assert.equal(existing.log[1], "invoke:extract_cover_art:/tmp/previewed.jpg");
});

test("extracting cover art reports only what happened", async () => {
  const cancelled = previewHarness({ destination: null });
  await cancelled.context.extractCoverArt(cancelled.track());
  assert.ok(!cancelled.log.includes("status:Saved cover art."), "a cancelled save dialog is not reported as saved");
  assert.equal(cancelled.log.at(-1), "release:/tmp/cover.jpg:false");

  const failed = previewHarness({ invokeError: new Error("disk full") });
  await failed.context.extractCoverArt(failed.track());
  assert.deepEqual(failed.log.slice(-2), ["error:Could not save cover art.:disk full", "release:/tmp/cover.jpg:false"]);

  const missing = previewHarness({ cover: "", ensure: async () => "" });
  await missing.context.extractCoverArt(missing.track({ coverPath: "" }));
  assert.deepEqual(missing.log, ["ensure:1", "status:This cover art could not be loaded."]);

  const bare = previewHarness();
  await bare.context.extractCoverArt(bare.track({ hasArtwork: false }));
  assert.deepEqual(bare.log, []);
});
