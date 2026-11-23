import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { closeFlowHarness } from "./helpers/close-flow.js";
import { formatterCloseHarness } from "./helpers/formatter-close.js";
import { createFormatterHarness } from "./helpers/formatter.js";
import { filenameSchemeFields } from "../track-state.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the Vauta toolbar Tools menu opens one Automatic Filename Formatter window", async () => {
  const [html, rust] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);
  assert.match(html, /id="tools-menu-action"[^>]*aria-label="Tools"[^>]*aria-haspopup="menu"/);
  assert.match(html, /id="tools-menu"[^>]*role="menu"[\s\S]+?data-tool="filename-formatter"[\s\S]+?Automatic Filename Formatter…/);
  assert.doesNotMatch(html, /experimental-badge/);
  assert.match(html, /id="tools-menu-action"[^>]*aria-label="Tools"[\s\S]+?<svg class="button-icon" viewBox="0 0 24 24" aria-hidden="true"><path/);
  assert.doesNotMatch(rust, /SubmenuBuilder::with_id\(app, "tools", "Tools"\)/);
  assert.match(rust, /get_webview_window\("filename-formatter"\)[\s\S]+?window\.set_focus\(\)/);
  assert.match(rust, /\.title\("Automatic Filename Formatter"\)/);
});

test("the formatter previews automatically and reserves its warning for disk changes", async () => {
  const html = await readFile(path.join(projectRoot, "formatter.html"), "utf8");
  assert.match(html, /id="warning-modal"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(html, /id="warning-modal"[^>]*class="[^"]*hidden/);
  assert.match(html, /id="warning-description">This changes filenames on disk\. Vauta cannot undo these changes\.<\/p>/);
  assert.doesNotMatch(html, /id="(?:experimental-badge|review-names|copy-report)"/);
  assert.doesNotMatch(html, /Build filenames from|Open files use their tags currently saved|Choose music and review the scheme|Nothing has been reviewed/);
  assert.match(html, /id="filename-scheme" value="\{Artist\} - \{Title\}"/);
  // Every pattern token has an Insert button.
  assert.deepEqual([...html.matchAll(/data-field="([^"]+)"/g)].map(([, field]) => field), filenameSchemeFields);
  assert.match(html, /id="use-open-files"[^>]*>Use files open in Vauta</);
  assert.match(html, /id="add-files"[^>]*>Add files…</);
  assert.match(html, /id="add-folders"[^>]*>Add folders…</);
  assert.match(html, /id="clear-sources"[^>]*>Clear list</);
  assert.match(html, /Preview filenames/);
  assert.match(html, /Uses tags saved on disk\./);
  assert.match(html, /id="retry-problems"/);
  assert.match(html, /id="row-context-menu"[^>]*role="menu"/);
  assert.match(html, /id="remove-context-track"[^>]*role="menuitem"/);
});

test("Add files asks the native picker and previews the chosen files", async () => {
  const ui = createFormatterHarness(command => {
    if (command === "select_audio_files") return ["/fixture/song.mp3"];
    if (command === "collect_filename_sources") return { entries: [{ sourcePath: "/fixture/song.mp3", currentFilename: "song.mp3", proposedFilename: null, status: "pending", reason: null }], limitReached: false };
    if (command === "plan_filename_renames") return { planId: "p", entries: [], readyCount: 0, unchangedCount: 0, failedCount: 0, limitReached: false };
    throw new Error(`Unexpected command: ${command}`);
  });
  await ui.$("#add-files").onclick();
  await ui.drain();
  assert.deepEqual(ui.calls.map(call => call.command).slice(0, 2), ["select_audio_files", "collect_filename_sources"]);
  assert.deepEqual(ui.calls[1].args.paths, ["/fixture/song.mp3"]);
});

// The "Use files open in Vauta" round trip (request_editor_paths, the editor's
// formatter-paths-request answer, and editor-paths-response) runs in the desktop
// journey "Vauta renamed a file from tags in the formatter and kept the open
// editor track synchronized" (runFilenameFormatter).

test("every formatter close route uses the guarded native close command", async () => {
  const closed = formatterCloseHarness();
  const event = await closed.nativeClose();
  assert.equal(event.defaultPrevented, true, "the window never closes without the native guard");
  assert.deepEqual(closed.events.filter(item => item[0] === "invoke"), [["invoke", "close_filename_formatter"]]);
  assert.equal(closed.state.closed, true);
  assert.equal(closed.state.epoch, 1, "in-flight formatter work is invalidated");

  const applying = formatterCloseHarness({ applying: true });
  await applying.nativeClose();
  assert.deepEqual(applying.events, [["status", "Wait for renaming to finish before closing this window."]]);
  assert.equal(applying.state.closed, false);

  const refused = formatterCloseHarness({ invoke: async () => { throw "Wait for renaming to finish before closing this window."; } });
  await refused.nativeClose();
  assert.equal(refused.state.closed, false, "a refused close keeps the window usable");
  assert.equal(refused.events.at(-1)[0], "statusError");
});

test("the formatter's cancel button never closes the window", async () => {
  const source = await readFile(path.join(projectRoot, "formatter.js"), "utf8");
  assert.doesNotMatch(source, /cancel-warning"\)\.onclick[^\n]*requestFormatterClose/);
});

test("the native close command refuses while a rename runs and closes only the formatter window", async () => {
  // close_filename_formatter takes an AppHandle and managed State, so only a
  // running app can execute it. The desktop journey "Vauta renamed a file from
  // tags..." (runFilenameFormatter) closes the window through it.
  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  assert.match(rust, /fn close_filename_formatter\([\s\S]+?is_active\(FileMutationKind::FilenameRename\)[\s\S]+?get_webview_window\("filename-formatter"\)[\s\S]+?\.destroy\(\)/);
});

test("open editor tracks synchronize after a committed external rename", () => {
  const h = closeFlowHarness({ tracks: [
    { id: 1, path: "/music/a.mp3", filename: "a", savedValues: { filename: "a" } },
    { id: 2, path: "/music/b.mp3", filename: "b", savedValues: { filename: "b" } },
  ] });
  h.fire("formatter-paths-request", { requestId: "r1" });
  h.fire("formatter-paths-request", {});
  assert.deepEqual(h.events.filter(event => event[0] === "invoke"),
    [["invoke", "provide_editor_paths", { requestId: "r1", paths: ["/music/a.mp3", "/music/b.mp3"] }]],
    "the editor answers a request with its open paths, and ignores a request without an id");

  h.fire("filename-rename-started", null);
  assert.equal(h.context.filenameRenameInProgress, true, "editing and saving pause during the rename");
  assert.deepEqual(h.statuses(), ["Renaming files from tags…"]);

  h.fire("filename-rename-finished", { renamed: [{ oldPath: "/music/a.mp3", newPath: "/music/Artist - A.mp3", filename: "Artist - A" }] });
  assert.equal(h.context.filenameRenameInProgress, false);
  assert.equal(h.state.tracks[0].path, "/music/Artist - A.mp3");
  assert.equal(h.state.tracks[0].filename, "Artist - A");
  assert.equal(h.state.tracks[1].path, "/music/b.mp3", "unrelated tracks keep their path");
  assert.equal(h.statuses().at(-1), "Updated 1 open track after renaming.");
  assert(h.state.trackPaths.has("/music/Artist - A.mp3"), "the duplicate-path index follows the rename");
});

test("the formatter window is packaged and receives only the existing narrow capability", async () => {
  const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "tauri.conf.json"), "utf8"));
  const capability = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "capabilities", "default.json"), "utf8"));
  for (const asset of ["../formatter.html", "../formatter.js", "../formatter.css", "../tokens.css"]) {
    assert(config.build.frontendDist.includes(asset), `${asset} is not packaged`);
  }
  assert(capability.windows.includes("filename-formatter"));
  assert(!capability.permissions.includes("core:default"));
});
