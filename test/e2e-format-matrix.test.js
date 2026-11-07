import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createFlacFixture } from "../e2e/flac-fixture.js";
import { audioFormats, journeyFormats } from "../e2e/format-matrix.js";
import { createM4aFixture } from "../e2e/m4a-fixture.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("journeys run in their assigned format, or every format for the full matrix", () => {
  assert.deepEqual(audioFormats, ["MP3", "M4A", "FLAC"]);
  assert.deepEqual(journeyFormats(undefined, false), audioFormats);
  assert.deepEqual(journeyFormats("FLAC", false), ["FLAC"]);
  assert.deepEqual(journeyFormats("FLAC", true), audioFormats);
  assert.throws(() => journeyFormats("OGG", false), /Unknown audio format: OGG/);
});

test("journeys that reach format-specific native code run against every format", async () => {
  const runner = await readFile(path.join(projectRoot, "e2e", "run.js"), "utf8");
  // These reach the per-format tag, track-total, and artwork code in
  // audio_metadata.rs, so the everyday suite keeps all three formats.
  for (const journey of [
    "runGoldenPath",
    "runArtworkReplacement",
    "runCoverExtraction",
    "runMetadataLayouts",
    "runAuthoritativeArtwork",
    "runAuthoritativeArtworkReplacement",
  ]) {
    assert.match(runner, new RegExp(`runFormatMatrix\\((?:(?!runInFormat\\()[^;])*?\\b${journey}\\b`), journey);
  }
  // The save dialog's long-filename layout check runs only on the MP3 pass.
  assert.match(runner, /runInFormat\("MP3", "\[Authoritative\] Explicit per-file[^;]*runAuthoritativeSave\b/);
  assert.match(runner, /process\.argv\.includes\("--full-matrix"\)/);
  assert.match(runner, /createMixedFixture/);
  assert.match(runner, /runMixedSave/);
  assert.match(runner, /runAlacSmoke/);
  assert.match(runner, /codec: "alac"/);
});

test("the full desktop script runs the full format matrix", async () => {
  const { scripts } = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.equal(scripts["test:e2e:full"], "npm run build:e2e && node e2e/run.js --full-matrix");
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
