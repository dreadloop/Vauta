import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const backend = readFileSync(new URL("../src-tauri/src/import.rs", import.meta.url), "utf8");
const session = readFileSync(new URL("../src-tauri/src/session.rs", import.meta.url), "utf8");
const recovery = readFileSync(new URL("../src-tauri/src/recovery.rs", import.meta.url), "utf8");
const saveTransaction = readFileSync(new URL("../src-tauri/src/save_transaction.rs", import.meta.url), "utf8");
const frontend = readFileSync(new URL("../main.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("folder scans classify unsupported, duplicate, and inaccessible items", () => {
  assert.doesNotMatch(root, /\.filter_map\(Result::ok\)/);
  assert.doesNotMatch(backend, /\.filter_map\(Result::ok\)/);
  assert.doesNotMatch(session, /\.filter_map\(Result::ok\)/);
  assert.doesNotMatch(recovery, /\.filter_map\(Result::ok\)/);
  assert.doesNotMatch(saveTransaction, /\.filter_map\(Result::ok\)/);
  assert.match(backend, /const MAX_IMPORT_ISSUE_DETAILS: usize = 100/);
  assert.match(backend, /Err\(error\) => Some\(Err\(error\)\)/);
  assert.match(backend, /issue_counts\.unsupported \+= 1/);
  assert.match(backend, /issue_counts\.duplicate \+= 1/);
  assert.match(backend, /issue_counts\.access \+= 1/);
  assert.match(backend, /if supported && !seen_candidates\.insert\(candidate\.clone\(\)\)[\s\S]+?issue_counts\.duplicate \+= 1[\s\S]+?else if !supported[\s\S]+?issue_counts\.unsupported \+= 1/);
  assert.match(backend, /"Already included in this import\."/);
  assert.match(backend, /Open an MP3, M4A, or FLAC file/);
  assert.match(backend, /issues: Vec<ImportIssue>/);
  assert.match(backend, /filter_entry\(\|entry\|[\s\S]+?entry\.depth\(\) == 0[\s\S]+?!is_ignored_discovered_entry/);
});

test("final import status uses rows actually appended and reports already-open files", () => {
  assert.match(frontend, /job\.loaded \+= appended\.addedTracks\.length/);
  assert.match(frontend, /Loaded \$\{job\.loaded\} track/);
  assert.match(frontend, /Already open in Vauta\./);
  assert.match(frontend, /job\.issueCounts\[issue\.category\] \+= 1/);
  assert.match(frontend, /if \(!track\.tagError\) continue/);
  assert.match(frontend, /category: "tagRead"/);
});

test("import issues show one concise warning with two bounded detail sections", () => {
  assert.match(frontend, /statusWithImportIssues\(finalStatus, counts, issues\)/);
  assert.match(frontend, /issues\.slice\(0, MAX_IMPORT_ISSUE_DETAILS\)/);
  assert.match(frontend, /Showing \$\{shown\.toLocaleString\(\)\} detail\$\{shown === 1 \? "" : "s"\}; remaining details were omitted/);
  assert.match(frontend, /path\.textContent = issue\.path/);
  assert.match(frontend, /reason\.textContent = issue\.diagnostic \? errorDetails\(issue\.reason\) : presentation\.message/);
  assert.match(frontend, /appendErrorDetail\(item, presentation\)/);
  assert.match(frontend, /hideModal\(importDetailsModal\)/);
  assert.match(frontend, /showModal\(importDetailsModal, importDetailsButton\)/);
  assert.match(frontend, /event\.key !== "Escape" \|\| importDetailsModal\.classList\.contains\("hidden"\)/);
  assert.match(html, /id="import-details"[\s\S]+?Show details…/);
  assert.match(html, /id="import-details-modal"[\s\S]+?id="not-loaded-list"[\s\S]+?id="loaded-warning-list"/);
  assert.match(html, /aria-describedby="import-details-summary"/);
});

test("ordinary status changes clear the previous import report", () => {
  assert.match(frontend, /const status = \(text\) => \{[\s\S]+?importIssueReport = null;[\s\S]+?importDetailsButton\.classList\.add\("hidden"\)/);
});
