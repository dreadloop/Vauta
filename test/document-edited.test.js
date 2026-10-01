import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../main.js", import.meta.url), "utf8");
const syncSource = source.slice(source.indexOf("let desiredDocumentEdited"), source.indexOf("const undoAction"));

function harness(platform = "MacIntel") {
  const requests = [];
  const errors = [];
  const context = vm.createContext({
    navigator: { platform },
    console: { error: (...args) => errors.push(args) },
    invoke: (command, args) => new Promise((resolve, reject) => {
      requests.push({ command, edited: args.edited, resolve, reject });
    }),
  });
  vm.runInContext(syncSource, context);
  return { sync: edited => context.syncDocumentEdited(edited), requests, errors };
}

test("native indicator initializes clean, deduplicates, and coalesces in-flight changes", async () => {
  const { sync, requests } = harness();
  const initial = sync(false);
  assert.equal(requests[0].command, "set_document_edited");
  assert.equal(requests[0].edited, false);
  requests[0].resolve();
  await initial;
  await sync(false);
  assert.equal(requests.length, 1);

  const editing = sync(true);
  await sync(false);
  await sync(true);
  await sync(false);
  assert.equal(requests.length, 2, "only one update may be in flight");
  requests[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.equal(requests[2].edited, false, "the latest clean state follows the older dirty update");
  requests[2].resolve();
  await editing;
  await sync(false);
  assert.equal(requests.length, 3);
});

test("failed updates remain retryable without an automatic retry loop", async () => {
  const { sync, requests, errors } = harness();
  const failed = sync(true);
  requests[0].reject(new Error("Native failure"));
  await failed;
  assert.equal(errors.length, 1);
  assert.equal(requests.length, 1);
  const retry = sync(true);
  assert.equal(requests.length, 2);
  requests[1].resolve();
  await retry;
  await sync(true);
  assert.equal(requests.length, 2);
});

test("a newer state is synchronized even when the in-flight update fails", async () => {
  const { sync, requests } = harness();
  const pending = sync(true);
  await sync(false);
  requests[0].reject(new Error("Native failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].edited, false);
  requests[1].resolve();
  await pending;
});

test("other platforms do not send native indicator updates", async () => {
  for (const platform of ["Win32", "Linux x86_64"]) {
    const { sync, requests } = harness(platform);
    await sync(true);
    await sync(false);
    assert.equal(requests.length, 0);
  }
});

test("indicator uses the same cached dirty count as the Save controls", () => {
  assert.match(source, /const changedTracks = dirtyCounter.countOf\(state.tracks\);\s+void syncDocumentEdited\(changedTracks > 0\);/);
});
