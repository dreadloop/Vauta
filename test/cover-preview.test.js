import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("cover art can be previewed from its context menu at an 80% window fit", async () => {
  const [html, frontend, styles] = await Promise.all([
    readFile(path.join(projectRoot, "index.html"), "utf8"),
    readFile(path.join(projectRoot, "main.js"), "utf8"),
    readFile(path.join(projectRoot, "styles.css"), "utf8"),
  ]);

  assert.match(html, /data-action="preview"[^>]*>[\s\S]*?<span data-label>Preview<\/span>[\s\S]*?<\/button>/);
  assert.match(html, /data-action="extract-cover"[\s\S]+?Save cover art…[\s\S]+?data-action="remove"/);
  assert.match(html, /id="cover-preview-modal"[\s\S]+?aria-label="Cover art preview"/);
  assert.match(html, /id="close-cover-preview"[^>]*>[\s\S]*?<svg[^>]*viewBox="0 0 24 24"[^>]*>[\s\S]*?<path d="m7 7 10 10M17 7 7 17"/);
  assert.match(html, /id="extract-cover-preview"[^>]*title="Save cover art…"[^>]*aria-label="Save cover art…"[^>]*disabled/);
  assert.match(frontend, /target\.key !== "coverPath" \|\| !targetTrack\?\.hasArtwork/);
  assert.match(frontend, /extractCoverContextAction\.classList\.toggle\("hidden", target\.key !== "coverPath" \|\| !targetTrack\?\.hasArtwork\)/);
  assert.match(frontend, /track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(styles, /\.cover-preview-card \{[^}]*width:\s*80vmin;[^}]*height:\s*80vmin;/);
  assert.match(styles, /\.cover-preview-image \{[^}]*object-fit:\s*contain;/);
  assert.match(styles, /\.cover-preview-close,\s*\.cover-preview-action \{[^}]*top:\s*8px;[^}]*display:\s*grid;[^}]*place-items:\s*center;/);
  assert.match(styles, /\.cover-preview-close \{[^}]*left:\s*8px;/);
  assert.match(styles, /\.cover-preview-action \{[^}]*right:\s*8px;/);
  assert.match(styles, /\.cover-preview-close svg,\s*\.cover-preview-action svg \{[^}]*width:\s*17px;[^}]*height:\s*17px;[^}]*fill:\s*none;[^}]*stroke:\s*currentColor;/);
});

test("the cover preview closes from its button, backdrop, or Escape", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(frontend, /\$\("#close-cover-preview"\)\.onclick = closeCoverPreview/);
  assert.match(frontend, /event\.target === coverPreviewModal\) closeCoverPreview\(\)/);
  assert.match(frontend, /event\.key !== "Escape" \|\| coverPreviewModal\.classList\.contains\("hidden"\)/);
});

test("cover art extraction shares the current full-quality artwork path", async () => {
  const [frontend, native, nativeRoot] = await Promise.all([
    readFile(path.join(projectRoot, "main.js"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8"),
    readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8"),
  ]);

  assert.match(frontend, /async function extractCoverArt\(track, existingPath = null\)/);
  assert.match(frontend, /path = existingPath \|\| track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(frontend, /retained = retainActiveTempCoverPath\(path\)/);
  assert.match(frontend, /invoke\("extract_cover_art", \{ sourcePath: path \}\)/);
  assert.match(frontend, /if \(retained\) releaseActiveTempCoverPath\(path, false\)/);
  assert.match(frontend, /extractCoverArt\(activeCoverPreviewTrack, activeCoverPreviewPath\)/);
  assert.match(frontend, /if \(destination\) status\("Saved cover art\."\)/);
  assert.match(native, /fn extract_cover_art\(source_path: String\)/);
  assert.match(native, /set_file_name\(format!\("cover\.\{extension\}"\)\)/);
  assert.match(native, /add_filter\(filter_name, &\[extension\]\)/);
  assert.match(nativeRoot, /artwork::select_cover_art,\s*artwork::extract_cover_art,/);
});
