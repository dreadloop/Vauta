import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const theme = await readFile(new URL("../theme-init.js", import.meta.url), "utf8");
const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

test("native listener registration retries and reports persistent failures", () => {
  assert.match(source, /async function listenWithRetry[\s\S]+?tauri\.event\.listen\(eventName, handler\)[\s\S]+?setTimeout\(resolve, 0\)[\s\S]+?tauri\.event\.listen\(eventName, handler\)/);
  assert.match(source, /Promise\.all\(\[filenameRenameStartedListenerReady, filenameRenameFinishedListenerReady\]\)[\s\S]+?disabled = true[\s\S]+?statusError\(/);
  assert.match(source, /Could not receive files opened from the system/);
});

test("startup reveal has frontend retry and native watchdog", () => {
  assert.match(theme, /async function revealWithRetry[\s\S]+?setTimeout\(resolve, 100\)[\s\S]+?invoke\("reveal_window"\)/);
  assert.match(rust, /fn schedule_window_reveal_watchdog[\s\S]+?Duration::from_secs\(2\)[\s\S]+?window\.is_visible\(\)[\s\S]+?window\.show\(\)/);
});

test("temporary artwork deletion serializes history and bounds failures", () => {
  assert.match(source, /const inFlightTempCoverCleanup = new Set\(\)/);
  assert.match(source, /MAX_TEMP_COVER_CLEANUP_ATTEMPTS = 3/);
  assert.match(source, /MAX_FAILED_TEMP_COVER_CLEANUP = 256/);
  assert.match(source, /historyActionTouchesDeletingCover[\s\S]+?coverPathsInAction[\s\S]+?inFlightTempCoverCleanup/);
  assert.match(source, /if \(historyActionTouchesDeletingCover\(action\)\) return status/);
});

test("column-width persistence cannot interrupt resize teardown", () => {
  const persistence = source.match(/function persistColumnWidths\(\) \{[\s\S]+?\n\}/)?.[0];
  assert(persistence);
  assert.match(persistence, /try \{[\s\S]+?localStorage\.setItem[\s\S]+?catch/);
  assert.match(source, /persistColumnWidths\(\);[\s\S]+?removeEventListener\("pointermove"/);
});
