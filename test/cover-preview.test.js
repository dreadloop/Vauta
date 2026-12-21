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
    toggle: (name, force) => (force ? set.add(name) : set.delete(name)),
  };
}

function previewHarness({ cover = "/tmp/cover.jpg", ensure = async () => "/tmp/loaded.jpg", destination = "/Users/x/cover.jpg", invokeError = null } = {}) {
  const log = [];
  const handlers = {};
  const modalClasses = classes(["hidden"]);
  const image = {
    classList: classes(["hidden"]), src: "", alt: "",
    removeAttribute: name => { log.push(`image.removeAttribute:${name}`); image.src = ""; },
  };
  const modal = { classList: modalClasses, addEventListener: (_type, callback) => { handlers.modalPointerDown = callback; } };
  const extractButton = { disabled: false, onclick: null };
  const closeButton = { onclick: null };
  const loading = { classList: classes() };
  const context = {
    coverPreviewModal: modal, coverPreviewImage: image, coverPreviewLoading: loading, extractCoverPreviewAction: extractButton,
    $: selector => { if (selector !== "#close-cover-preview") throw new Error(selector); return closeButton; },
    document: { addEventListener: (type, callback) => { handlers[`document.${type}`] = callback; } },
    showModal: target => { modalClasses.remove("hidden"); log.push("showModal"); return target; },
    hideModal: () => { modalClasses.add("hidden"); log.push("hideModal"); },
    ensureTrackCover: async track => { log.push(`ensure:${track.id}`); return ensure(track); },
    retainActiveTempCoverPath: pathValue => { log.push(`retain:${pathValue}`); return true; },
    releaseActiveTempCoverPath: (pathValue, deleteFile) => log.push(`release:${pathValue}:${deleteFile}`),
    assetUrl: pathValue => `asset://${pathValue}`,
    invoke: async (command, args) => {
      log.push(`invoke:${command}:${args.sourcePath}`);
      if (invokeError) throw invokeError;
      return destination;
    },
    status: text => log.push(`status:${text}`),
    statusError: (text, error) => log.push(`error:${text}:${error.message}`),
  };
  runMainSlices(context, ["let coverPreviewRequest = 0;", '$("#clear-tag").onclick =']);
  const track = (values = {}) => ({ id: 1, hasArtwork: true, coverPath: cover, album: "Album", filename: "a.mp3", ...values });
  return { context, log, handlers, modal, image, extractButton, closeButton, loading, track };
}

test("cover art can be previewed from its context menu at an 80% window fit", async () => {
  const [html, styles] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "styles.css"), "utf8"),
  ]);

  assert.match(html, /data-action="preview"[^>]*>[\s\S]*?<span data-label>Preview<\/span>[\s\S]*?<\/button>/);
  assert.match(html, /data-action="extract-cover"[\s\S]+?Save cover art…[\s\S]+?data-action="remove"/);
  assert.match(html, /id="cover-preview-modal"[\s\S]+?aria-label="Cover art preview"/);
  assert.match(html, /id="close-cover-preview"[^>]*aria-label="Close cover art preview"/);
  assert.match(html, /id="extract-cover-preview"[^>]*title="Save cover art…"[^>]*aria-label="Save cover art…"[^>]*disabled/);
  assert.match(styles, /\.cover-preview-card \{[^}]*width:\s*80vmin;[^}]*height:\s*80vmin;/);
  assert.match(styles, /\.cover-preview-image \{[^}]*object-fit:\s*contain;/);
  assert.match(styles, /\.cover-preview-close svg,\s*\.cover-preview-action svg \{[^}]*width:\s*var\(--icon-size\);[^}]*height:\s*var\(--icon-size\);[^}]*fill:\s*none;[^}]*stroke:\s*currentColor;/);
});

test("the preview loads the track's cover, shows it, and enables Save cover art", async () => {
  const { context, log, image, loading, extractButton, modal, track } = previewHarness({ cover: "" });
  await context.previewCoverArt(track({ coverPath: "" }));
  assert.deepEqual(log, ["image.removeAttribute:src", "showModal", "ensure:1", "retain:/tmp/loaded.jpg"]);
  assert.equal(image.src, "asset:///tmp/loaded.jpg");
  assert.equal(image.alt, "Cover art for Album");
  assert.equal(extractButton.disabled, false);
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(image.classList.contains("hidden"), true, "the image stays hidden until it loads");
  image.onload();
  assert.equal(image.classList.contains("hidden"), false);
  assert.equal(loading.classList.contains("hidden"), true);
});

test("the preview uses the track's own cover without loading another", async () => {
  const { context, log, image, track } = previewHarness();
  await context.previewCoverArt(track({ album: "" }));
  assert.ok(!log.some(entry => entry.startsWith("ensure:")));
  assert.equal(image.src, "asset:///tmp/cover.jpg");
  assert.equal(image.alt, "Cover art for a.mp3");
});

test("a preview that cannot load its cover closes and says so", async () => {
  const { context, log, modal, extractButton, track } = previewHarness({ cover: "", ensure: async () => null });
  await context.previewCoverArt(track({ coverPath: "" }));
  assert.equal(modal.classList.contains("hidden"), true);
  assert.equal(extractButton.disabled, true);
  assert.equal(log.at(-1), "status:This cover art could not be loaded.");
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

test("the cover preview closes from its button, backdrop, or Escape", async () => {
  const { context, handlers, closeButton, modal, track } = previewHarness();
  const open = async () => { await context.previewCoverArt(track()); assert.equal(modal.classList.contains("hidden"), false); };

  await open();
  closeButton.onclick();
  assert.equal(modal.classList.contains("hidden"), true);

  await open();
  handlers.modalPointerDown({ target: {} });
  assert.equal(modal.classList.contains("hidden"), false, "a press inside the card keeps the preview open");
  handlers.modalPointerDown({ target: modal });
  assert.equal(modal.classList.contains("hidden"), true);

  await open();
  const other = { key: "a", prevented: false, preventDefault() { this.prevented = true; } };
  handlers["document.keydown"](other);
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(other.prevented, false);
  const escape = { key: "Escape", prevented: false, preventDefault() { this.prevented = true; } };
  handlers["document.keydown"](escape);
  assert.equal(modal.classList.contains("hidden"), true);
  assert.equal(escape.prevented, true);

  const closedEscape = { key: "Escape", prevented: false, preventDefault() { this.prevented = true; } };
  handlers["document.keydown"](closedEscape);
  assert.equal(closedEscape.prevented, false, "Escape is left to other handlers when the preview is closed");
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
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log, ["retain:/tmp/loaded.jpg", "invoke:extract_cover_art:/tmp/loaded.jpg", "status:Saved cover art.", "release:/tmp/loaded.jpg:false"]);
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
