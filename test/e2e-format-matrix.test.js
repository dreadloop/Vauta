import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("format-bearing desktop workflows run against MP3, M4A, and FLAC", async () => {
  const runner = await readFile(path.join(projectRoot, "e2e", "run.js"), "utf8");
  assert.match(runner, /\["MP3", createFixture\][\s\S]+\["M4A", createM4aFixture\][\s\S]+\["FLAC", createFlacFixture\]/);
  for (const journey of [
    "runGoldenPath",
    "runArtworkReplacement",
    "runUndoRedoSave",
    "runFilenameConflict",
    "runFilenameFormatter",
    "runUnsavedClose",
    "runBatchEditing",
    "runFind",
    "runMetadataLayouts",
  ]) {
    assert.match(runner, new RegExp(`runFormatMatrix\\([\\s\\S]*?${journey}`));
  }
  assert.match(runner, /createMixedFixture/);
  assert.match(runner, /runMixedSave/);
  assert.match(runner, /runAlacSmoke/);
  assert.match(runner, /codec: "alac"/);
});

test("the FLAC desktop fixture supports batches, conflicts, artwork, and direct metadata inspection", async () => {
  const fixture = await readFile(path.join(projectRoot, "e2e", "flac-fixture.js"), "utf8");
  assert.match(fixture, /batchSize = 1/);
  assert.match(fixture, /withFilenameConflict = false/);
  assert.match(fixture, /withArtwork = false/);
  assert.match(fixture, /export function readFlacFixture/);
  assert.match(fixture, /audioHash: contentHash\(contents\.subarray\(audioOffset\)\)/);
});

test("the M4A desktop fixture supports batches, conflicts, artwork, and direct metadata inspection", async () => {
  const fixture = await readFile(path.join(projectRoot, "e2e", "m4a-fixture.js"), "utf8");
  assert.match(fixture, /batchSize = 1/);
  assert.match(fixture, /withFilenameConflict = false/);
  assert.match(fixture, /withArtwork = false/);
  assert.match(fixture, /codec = "aac"/);
  assert.match(fixture, /export function readM4aFixture/);
  assert.match(fixture, /audioHash: mdatHash\(filePath\)/);
});
