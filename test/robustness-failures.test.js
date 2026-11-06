import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const theme = await readFile(new URL("../theme-init.js", import.meta.url), "utf8");
const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("native listener registration retries and reports persistent failures", () => {
  assert.match(source, /async function listenWithRetry[\s\S]+?tauri\.event\.listen\(eventName, handler\)[\s\S]+?setTimeout\(resolve, 0\)[\s\S]+?tauri\.event\.listen\(eventName, handler\)/);
  assert.match(source, /Promise\.all\(\[filenameRenameStartedListenerReady, filenameRenameFinishedListenerReady\]\)[\s\S]+?disabled = true[\s\S]+?statusError\(/);
});

test("startup reveal has frontend retry and native watchdog", () => {
  assert.match(theme, /async function revealWithRetry[\s\S]+?setTimeout\(resolve, 100\)[\s\S]+?invoke\("reveal_window"\)/);
  assert.match(rust, /fn schedule_window_reveal_watchdog[\s\S]+?Duration::from_secs\(2\)[\s\S]+?window\.is_visible\(\)[\s\S]+?window\.show\(\)/);
});

test("Undo and Redo wait while the cover they restore is being deleted", () => {
  assert.match(source, /if \(historyActionTouchesDeletingCover\(action\)\) return status\("Artwork cleanup is in progress\. Try Undo again when it finishes\."\)/);
  assert.match(source, /if \(historyActionTouchesDeletingCover\(action\)\) return status\("Artwork cleanup is in progress\. Try Redo again when it finishes\."\)/);
});

test("column-width persistence cannot interrupt resize teardown", () => {
  const persistence = source.match(/function persistColumnWidths\(\) \{[\s\S]+?\n\}/)?.[0];
  assert(persistence);
  assert.match(persistence, /try \{[\s\S]+?localStorage\.setItem[\s\S]+?catch/);
  assert.match(source, /persistColumnWidths\(\);[\s\S]+?removeEventListener\("pointermove"/);
});
