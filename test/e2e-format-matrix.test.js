import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createFlacFixture } from "../e2e/flac-fixture.js";
import { createM4aFixture } from "../e2e/m4a-fixture.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("format-bearing desktop workflows run against MP3, M4A, and FLAC", async () => {
  const runner = await readFile(path.join(projectRoot, "e2e", "run.js"), "utf8");
  assert.match(runner, /\["MP3", createFixture\][\s\S]+\["M4A", createM4aFixture\][\s\S]+\["FLAC", createFlacFixture\]/);
  for (const journey of [
    "runGoldenPath",
    "runArtworkReplacement",
    "runCoverPreview",
    "runCoverExtraction",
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

function removeFixture(fixture) {
  rmSync(fixture.directory, { recursive: true, force: true });
}

for (const [label, create] of [["FLAC", createFlacFixture], ["M4A", createM4aFixture]]) {
  test(`the ${label} desktop fixture supports batches, conflicts, artwork, and direct metadata inspection`, () => {
    const plain = create();
    const full = create({ batchSize: 3, withFilenameConflict: true, withArtwork: true });
    try {
      assert.equal(plain.fixturePaths.length, 1, "a fixture holds one track unless asked for a batch");
      assert.equal(existsSync(plain.conflictPath), false, "no conflicting file without withFilenameConflict");
      assert.equal(plain.seedDistinctBatchMetadata, false);

      assert.equal(full.fixturePaths.length, 3);
      assert.equal(new Set(full.fixturePaths).size, 3);
      assert(full.fixturePaths.every(existsSync));
      assert.equal(full.seedDistinctBatchMetadata, true);
      assert(existsSync(full.conflictPath));
      assert.notEqual(full.conflictPath, full.fixturePath);
      assert.equal(full.conflictAudioHash, full.audioHash);

      for (const fixture of [plain, full]) {
        const inspected = fixture.read(fixture.fixturePath);
        assert.equal(inspected.audioHash, fixture.audioHash, "direct inspection reads the audio hash");
        assert.equal(typeof inspected.tags.TIT2, "string", "direct inspection reads the title tag");
      }
      assert.equal(typeof full.originalArtworkHash, "string", "withArtwork records the original cover hash");
      assert.equal(plain.originalArtworkHash, null);
    } finally {
      removeFixture(plain);
      removeFixture(full);
    }
  });
}

test("the M4A desktop fixture can build the ALAC codec for the smoke journey", () => {
  const fixture = createM4aFixture({ codec: "alac" });
  try {
    assert.equal(fixture.codec, "alac");
    const aac = createM4aFixture();
    try {
      assert.equal(aac.codec, "aac", "AAC stays the default codec");
      assert.notEqual(aac.audioHash, fixture.audioHash, "the codec selects a different fixture file");
    } finally {
      removeFixture(aac);
    }
    assert.equal(fixture.read(fixture.fixturePath).audioHash, fixture.audioHash);
  } finally {
    removeFixture(fixture);
  }
});
