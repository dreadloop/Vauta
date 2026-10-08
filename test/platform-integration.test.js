import { sourceSection } from "./helpers/source-section.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("clipboard copying uses the cross-platform Tauri plugin", async () => {
  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const cargo = await readFile(path.join(projectRoot, "src-tauri", "Cargo.toml"), "utf8");

  assert.match(cargo, /tauri-plugin-clipboard-manager = "2"/);
  assert.match(rust, /\.plugin\(tauri_plugin_clipboard_manager::init\(\)\)/);
  assert.match(rust, /app\.clipboard\(\)[\s\S]+?\.write_image\(&image\)/);
  assert.doesNotMatch(rust, /Copying cover art is only supported on macOS/);
});

test("packaged Windows and Linux builds register MP3, M4A, and FLAC file opening", async () => {
  for (const platform of ["windows", "linux"]) {
    const config = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", `tauri.${platform}.conf.json`), "utf8"));
    assert(config.bundle.fileAssociations.some(association => association.ext.includes("mp3")), `${platform} MP3 association is missing`);
    assert(config.bundle.fileAssociations.some(association => association.ext.includes("m4a") && association.mimeType === "audio/mp4"), `${platform} M4A association is missing`);
    assert(config.bundle.fileAssociations.some(association => association.ext.includes("flac") && association.mimeType === "audio/flac"), `${platform} FLAC association is missing`);
  }

  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  assert.match(rust, /forward_open_paths\(app, launch_open_paths\(&args, Path::new\(&cwd\)\)\)/);
  assert.match(rust, /forward_open_paths\(app\.handle\(\), launch_open_paths\(&args, &cwd\)\)/);
});

test("startup installs path and import-progress listeners before draining launch paths", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(frontend, /const trackLoadProgressListenerReady = listenWithRetry\("track-load-progress"/);
  assert.match(frontend, /const openPathsListenerReady = listenWithRetry\("open-paths"/);
  assert.match(frontend, /Promise\.all\(\[trackLoadProgressListenerReady, openPathsListenerReady, openPathRejectionsListenerReady\]\)[\s\S]+?invoke\("take_pending_open_paths"\)/);
});

test("import progress flushing does not depend on a visible animation frame", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  const progressListener = sourceSection(frontend, 'const trackLoadProgressListenerReady = listenWithRetry("track-load-progress"', "const importDetailsModal");

  assert.match(progressListener, /queueMicrotask\(flushLoadProgress\)/);
  assert.doesNotMatch(progressListener, /requestAnimationFrame/);
});
