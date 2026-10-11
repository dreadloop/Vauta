import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import test from "node:test";
import { createFixture } from "../e2e/mp3-fixture.js";
import { createM4aFixture } from "../e2e/m4a-fixture.js";
import { createFlacFixture } from "../e2e/flac-fixture.js";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const original = readFileSync(new URL("../e2e/original-artwork.png", import.meta.url));
const replacement = readFileSync(new URL("../e2e/replacement-artwork.png", import.meta.url));

test("artwork fixtures keep distinct original and replacement images across audio formats", () => {
  for (const [bytes, size] of [[original, 32], [replacement, 96]]) {
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes[24], 8);
    assert.equal(bytes[25], 6);
  }
  assert.notEqual(hash(original), hash(replacement));
  for (const create of [createFixture, createM4aFixture, createFlacFixture]) {
    const fixture = create({ withArtwork: true });
    try {
      assert.equal(fixture.originalArtworkHash, hash(original));
      assert.equal(hash(readFileSync(fixture.replacementArtworkPath)), hash(replacement));
      if (fixture.seedArtwork) {
        assert.deepEqual(readFileSync(fixture.originalArtworkPath), original);
      } else {
        const pictures = fixture.read(fixture.fixturePath).artwork;
        for (const picture of pictures) {
          assert.equal(picture.mimeType, "image/png");
          assert.equal(picture.hash, hash(original));
          assert.deepEqual(picture.dimensions, { width: 32, height: 32 });
        }
        if (fixture.format === "flac") assert.deepEqual(pictures.map(p => p.pictureType), [3, 4]);
        else assert.equal(pictures.length, 1);
      }
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  }
});

test("FLAC fixture artwork changes preserve synthetic audio and unrelated metadata", () => {
  const hex = readFileSync(new URL("../src-tauri/test-fixtures/flac/tagged.flac.hex", import.meta.url), "utf8");
  const bytes = Buffer.from(hex.replace(/\s+/g, ""), "hex");
  assert.equal(bytes.subarray(0, 4).toString(), "fLaC");
  const nonPictureBlocks = [];
  const blockTypes = [];
  let offset = 4;
  let complete = false;
  while (offset + 4 <= bytes.length) {
    const type = bytes[offset] & 0x7f;
    const last = bytes[offset] & 0x80;
    const end = offset + 4 + bytes.readUIntBE(offset + 1, 3);
    assert(end <= bytes.length);
    blockTypes.push(type);
    if (type !== 6) nonPictureBlocks.push(bytes.subarray(offset, end));
    offset = end;
    if (last) { complete = true; break; }
  }
  assert(complete);
  assert.deepEqual(blockTypes, [0, 3, 4, 6, 6, 1]);
  // Pin the original tone, comments, seek table, and padding independently of artwork.
  assert.equal(hash(Buffer.concat(nonPictureBlocks)), "db54285859710b6af954fab93cd7cb75daa9a3e370cc434bdcb48ba49a40ebcc");
  assert.equal(hash(bytes.subarray(offset)), "9c306f35b2686b75bb57b5ae1f50048a9e3347a4e9f5765c1c64ef24d93d71d8");
});
