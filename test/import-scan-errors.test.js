import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const backend = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const frontend = readFileSync(new URL("../main.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("folder scans count traversal failures instead of silently dropping them", () => {
  assert.doesNotMatch(backend, /\.filter_map\(Result::ok\)/);
  assert.match(backend, /const MAX_SCAN_FAILURE_DETAILS: usize = 100/);
  assert.match(backend, /Err\(error\) => Some\(Err\(error\)\)/);
  assert.match(backend, /record_scan_failure\(/);
  assert.match(backend, /scan_failure_count/);
  assert.match(backend, /scan_failures: Vec<FilesystemScanFailure>/);
});

test("incomplete imports show one concise warning with optional bounded details", () => {
  assert.match(frontend, /statusWithScanFailures\(finalStatus, progress\.scanFailureCount, progress\.scanFailures\)/);
  assert.match(frontend, /Showing \$\{shown\} distinct paths/);
  assert.match(frontend, /path\.textContent = failure\.path/);
  assert.match(frontend, /reason\.textContent = failure\.error/);
  assert.match(html, /id="scan-details"[\s\S]+?Show details…/);
  assert.match(html, /id="scan-error-modal"[\s\S]+?id="scan-error-list"/);
});
