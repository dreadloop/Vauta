import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const theme = await readFile(new URL("../theme-init.js", import.meta.url), "utf8");
const rust = await readFile(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
const importer = await readFile(new URL("../src-tauri/src/import.rs", import.meta.url), "utf8");
const formatter = await readFile(new URL("../src-tauri/src/filename_formatter.rs", import.meta.url), "utf8");

test("startup recovery chooses the visible surface before revealing the window", () => {
  assert.match(theme, /invoke\("startup_recovery_status"\)/);
  assert.match(theme, /dataset\.startupMode = recovery\.blocked \? "recovery" : "editor"/);
  assert.match(theme, /dispatchEvent\(new CustomEvent\("vauta-startup-ready"/);
  const startupHandler = theme.slice(theme.indexOf('window.addEventListener("load"'));
  assert.ok(startupHandler.indexOf('invoke("startup_recovery_status")') < startupHandler.indexOf("await revealWithRetry()"));
});

test("the recovery screen offers safe resolution actions without an override", () => {
  assert.match(html, /id="startup-recovery"[\s\S]+?Retry recovery[\s\S]+?Show recovery files[\s\S]+?Copy details[\s\S]+?Quit Vauta/);
  assert.doesNotMatch(html, /continue anyway|ignore recovery|discard journal/i);
  assert.match(source, /invoke\("retry_startup_recovery"\)/);
  assert.match(source, /invoke\("show_startup_recovery_files"\)/);
  assert.match(source, /invoke\("write_text_to_clipboard"/);
});

test("queued launch paths drain once only after recovery unlocks", () => {
  assert.match(source, /let editorStartupActivated = false;/);
  assert.match(source, /async function activateEditorStartup\(\)[\s\S]+?if \(!editorStartupActivated\) \{[\s\S]+?invoke\("take_pending_open_paths"\)/);
  assert.match(source, /if \(!startupRecoveryBlocked\) \{[\s\S]+?activateEditorStartup\(\)/);
  assert.doesNotMatch(source, /Promise\.all\(\[trackLoadProgressListenerReady, openPathsListenerReady\]\)\s*\.then/);
});

test("native import and mutation entry points enforce startup recovery", () => {
  for (const [file, signature] of [
    [importer, "fn load_tracks_incrementally("],
    [rust, "async fn save_tracks("],
    [rust, "async fn open_filename_formatter("],
  ]) {
    const start = file.indexOf(signature);
    assert.notEqual(start, -1, `${signature} was not found`);
    assert.match(file.slice(start, start + 700), /recovery\.ensure_ready\(\)\?/);
  }
  for (const signature of ["async fn plan_filename_renames(", "async fn apply_filename_rename_plan("]) {
    const start = formatter.indexOf(signature);
    assert.notEqual(start, -1, `${signature} was not found`);
    assert.match(formatter.slice(start, start + 800), /recovery\.ensure_ready\(\)\?/);
  }
});

test("desktop journeys use isolated transaction data", () => {
  assert.match(rust, /cfg\(feature = "e2e"\)[\s\S]+?VAUTA_E2E_APP_DATA_DIR/);
  assert.match(rust, /transaction_data_dir\(&app\)[\s\S]+?create_save_journal/);
  assert.match(formatter, /transaction_data_dir\(&?app\)[\s\S]+?create_rename_journal/);
});
