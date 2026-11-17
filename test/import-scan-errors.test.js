import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { importProgressHarness, settle, statusHarness, track } from "./helpers/import-progress.js";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const nativeSources = Object.fromEntries(["lib", "import", "session", "recovery", "save_transaction"]
  .map(name => [name, readFileSync(new URL(`../src-tauri/src/${name}.rs`, import.meta.url), "utf8")]));

test("folder scans never swallow an unreadable entry", () => {
  for (const [name, source] of Object.entries(nativeSources)) {
    assert.doesNotMatch(source, /\.filter_map\(Result::ok\)/, `${name}.rs must report errors instead of dropping them`);
  }
});

// process_import_request needs a live AppHandle to emit progress, so no Rust unit
// test can run its classification. The scan itself (ignored entries, an unreadable
// root, symlinks) is covered by the folder_scan tests in import.rs, the skip reasons
// by import_file_type_classification_is_case_insensitive_and_explains_skips, and the
// unsupported and symbolic-link counts by the "Vauta reported unsupported files and
// unreadable tags without blocking supported tracks" desktop journey. Duplicate and
// inaccessible items have no cheaper check than the source.
test("the import worker counts each kind of skipped item", () => {
  const backend = nativeSources.import;
  assert.match(backend, /issue_counts\.unsupported \+= 1/);
  assert.match(backend, /issue_counts\.duplicate \+= 1/);
  assert.match(backend, /issue_counts\.access \+= 1/);
  assert.match(backend, /if supported && !seen_candidates\.insert\(candidate\.clone\(\)\)[\s\S]+?issue_counts\.duplicate \+= 1[\s\S]+?else if !supported[\s\S]+?issue_counts\.unsupported \+= 1/);
  assert.match(backend, /"Already included in this import\."/);
});

test("final import status uses rows actually appended and reports already-open files", async () => {
  const h = importProgressHarness({ existing: [track("/music/open.mp3")] });
  const job = h.jobs.start();
  h.progress({
    jobId: job, scanned: 3, loaded: 3, finished: true,
    tracks: [track("/music/open.mp3"), track("/music/new.mp3"), track("/music/bad.mp3", { tagError: "Could not read ID3 tags" })],
  });
  await settle();
  assert.equal(h.state.tracks.length, 3, "the already-open file is not added again");
  assert.equal(h.statuses().at(-1), "Loaded 2 tracks after scanning 3 files. 1 item was not loaded. 1 track loaded with unreadable metadata and cannot be saved.");
  assert.deepEqual(h.report().counts, { unsupported: 0, duplicate: 1, access: 0, tagRead: 1 });
  assert.deepEqual(h.report().issues.map(({ path, reason, category }) => ({ path, reason, category })), [
    { path: "/music/open.mp3", reason: "Already open in Vauta.", category: "duplicate" },
    { path: "/music/bad.mp3", reason: "Could not read ID3 tags", category: "tagRead" },
  ]);
  assert.equal(h.state.loadingJobs.has(job), false, "a finished job is released");
  assert.equal(h.context.importDetailsButton.classList.contains("hidden"), false, "Show details… appears with the warning");
});

test("progress before the last batch reports counts without a final summary", async () => {
  const h = importProgressHarness();
  const job = h.jobs.start();
  h.progress({ jobId: job, scanned: 1, loaded: 1, finished: false, tracks: [track("/music/a.mp3")] });
  await settle();
  assert.equal(h.statuses().at(-1), "Loaded 1 track; scanned 1 file…");
  assert.equal(h.report(), null);
  assert.equal(h.state.loadingJobs.has(job), true);
});

test("a limit stop names the limit and keeps the skipped-item warnings", async () => {
  const h = importProgressHarness();
  const job = h.jobs.start();
  h.progress({ jobId: job, scanned: 4, loaded: 2, finished: true, limitReached: true, issueCounts: { unsupported: 2 }, tracks: [track("/music/a.mp3"), track("/music/b.mp3")] });
  await settle();
  assert.equal(h.statuses().at(-1), "Import stopped at Vauta's 50,000-file import limit. 2 tracks are open. 2 items were not loaded.");
});

test("import issues show one concise warning with bounded details", async () => {
  const h = importProgressHarness();
  const job = h.jobs.start();
  const issues = Array.from({ length: 150 }, (_, index) => ({ path: `/music/skip-${index}.wav`, reason: "Unsupported file type (.wav). Open an MP3, M4A, or FLAC file.", category: "unsupported" }));
  h.progress({ jobId: job, scanned: 151, loaded: 1, finished: true, issueCounts: { unsupported: 150 }, issues, tracks: [track("/music/a.mp3")] });
  await settle();
  assert.equal(h.report().counts.unsupported, 150, "totals survive the detail cap");
  assert.equal(h.report().issues.length, 100, "details are capped");
  assert.equal(h.context.importDetailsButton.classList.contains("hidden"), false);

  h.openDetails();
  assert.equal(h.element("#import-details-summary").textContent, "150 items were not loaded. Showing 100 details; remaining details were omitted.");
  assert.equal(h.element("#not-loaded-title").textContent, "Not loaded (150)");
  assert.equal(h.element("#not-loaded-list").children.length, 100);
  assert.deepEqual(h.events.filter(event => event[0] === "showModal"), [["showModal", "#import-details-modal", "#import-details"]]);
});

test("import details split not-loaded items from loaded-with-warning tracks and show paths as text", async () => {
  const h = importProgressHarness();
  const job = h.jobs.start();
  const hostile = "/music/<img src=x onerror=alert(1)>.wav";
  h.progress({
    jobId: job, scanned: 2, loaded: 1, finished: true, issueCounts: { unsupported: 1 },
    issues: [{ path: hostile, reason: "Unsupported file type (.wav). Open an MP3, M4A, or FLAC file.", category: "unsupported" }],
    tracks: [track("/music/bad.mp3", { tagError: "Could not read ID3 tags" })],
  });
  await settle();
  h.openDetails();
  assert.equal(h.element("#import-details-title").textContent, "Import details");
  assert.equal(h.element("#import-details-summary").textContent, "1 item was not loaded; 1 track was loaded with warnings.");
  const [notLoaded] = h.element("#not-loaded-list").children;
  // The filename leads and the folder follows the reason; both are assigned as text, never as markup.
  assert.equal(notLoaded.children[0].textContent, hostile.slice(hostile.lastIndexOf("/") + 1));
  assert.equal(notLoaded.children[0].title, hostile);
  assert.equal(notLoaded.children[2].textContent, `\u200e${hostile.slice(0, hostile.lastIndexOf("/"))}`);
  const [warning] = h.element("#loaded-warning-list").children;
  assert.equal(warning.children[0].textContent, "bad.mp3");
  assert.equal(warning.children[2].textContent, "\u200e/music");
  assert.equal(h.element("#loaded-warning-title").textContent, "Loaded with warnings (1)");
  assert.equal(h.element("#loaded-warning-omitted").classList.contains("hidden"), true);

  const withoutReport = importProgressHarness();
  withoutReport.openDetails();
  assert.deepEqual(withoutReport.events.filter(event => event[0] === "showModal"), [], "nothing opens without a report");
});

test("ordinary status changes clear the previous import report", () => {
  const h = statusHarness();
  h.importDetailsButton.classList.remove("hidden");
  h.status("Saved 1 track.");
  assert.deepEqual(h.reports(), [null, null]);
  assert.equal(h.importDetailsButton.classList.contains("hidden"), true);
  assert.equal(h.statusEl.textContent, "Saved 1 track.");
  // A finished save is marked as a success, and the next ordinary message clears the mark.
  h.status("Saved 1 track.", "success");
  assert.equal(h.statusEl.dataset.tone, "success");
  h.status("Ready.");
  assert.equal(h.statusEl.dataset.tone, undefined);
});

// Pressing Escape, closing the dialog, and returning focus to Show details… run
// in the desktop journey "Vauta reported unsupported files and unreadable tags
// without blocking supported tracks" (runImportDetails).

test("the import details dialog is wired in the page", () => {
  assert.match(html, /id="import-details"[\s\S]+?Show details…/);
  assert.match(html, /id="import-details-modal"[\s\S]+?id="not-loaded-list"[\s\S]+?id="loaded-warning-list"/);
  assert.match(html, /aria-describedby="import-details-summary"/);
});
