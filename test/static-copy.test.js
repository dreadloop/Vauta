import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

test("the status waits for runtime readiness and remains available to announcements", () => {
  assert.match(html, /id="status" aria-live="polite"><\/span>/);
  assert.match(html, /<p class="empty-formats">Vauta supports MP3, M4A, and FLAC files\.<\/p>/);
});

test("replacement confirmation names both history stacks and keeps its accessible description", () => {
  assert.match(html, /id="replace-undo-modal"[^>]*aria-describedby="replace-undo-warning"/);
  assert.match(html, /id="replace-undo-warning">This replacement is too large to undo\. Narrow your search, or continue without undo and clear the undo and redo history\. Files change only when you save\.<\/p>/);
  assert.match(html, /id="cancel-replace-without-undo"[^>]*data-initial-focus/);
});

test("actions retain clear scopes and the Replace disclosure names its visible control", () => {
  assert.match(html, /id="toggle-replace"[^>]*title="Show or hide replacement field" aria-label="Replace"[^>]*aria-controls="replace-row"[^>]*aria-expanded="false"/);
  assert.match(html, /id="clean-list"[^>]*title="Remove unchanged tracks from list"[^>]*aria-label="Remove unchanged tracks from list"[\s\S]+?>Remove unchanged tracks</);
  assert.match(html, /id="extract-cover-preview"[^>]*title="Save cover art…"[^>]*aria-label="Save cover art…"/);
  assert.match(html, /id="save-error-summary">These tracks were not saved\. Your edits to them are still open in Vauta\.<\/p>/);
});
