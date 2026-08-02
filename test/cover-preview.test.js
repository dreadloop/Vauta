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
  assert.match(html, /id="cover-preview-modal"[\s\S]+?aria-label="Cover art preview"/);
  assert.match(frontend, /target\.key !== "coverPath" \|\| !targetTrack\?\.hasArtwork/);
  assert.match(frontend, /track\.coverPath \|\| await ensureTrackCover\(track\)/);
  assert.match(styles, /\.cover-preview-card \{[^}]*width:\s*80vmin;[^}]*height:\s*80vmin;/);
  assert.match(styles, /\.cover-preview-image \{[^}]*object-fit:\s*contain;/);
  assert.match(styles, /\.cover-preview-close \{[^}]*top:\s*8px;[^}]*left:\s*8px;/);
});

test("the cover preview closes from its button, backdrop, or Escape", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");

  assert.match(frontend, /\$\("#close-cover-preview"\)\.onclick = closeCoverPreview/);
  assert.match(frontend, /event\.target === coverPreviewModal\) closeCoverPreview\(\)/);
  assert.match(frontend, /event\.key !== "Escape" \|\| coverPreviewModal\.classList\.contains\("hidden"\)/);
});
