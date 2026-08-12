import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function decodeHex(contents) {
  return Buffer.from(contents.replace(/\s+/g, ""), "hex");
}

export function mdatHash(filePath) {
  const contents = readFileSync(filePath);
  const hash = createHash("sha256");
  let found = false;
  for (let offset = 0; offset + 8 <= contents.length;) {
    const shortSize = contents.readUInt32BE(offset);
    const type = contents.subarray(offset + 4, offset + 8).toString("ascii");
    let size = shortSize;
    let header = 8;
    if (shortSize === 1) {
      if (offset + 16 > contents.length) break;
      size = Number(contents.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (shortSize === 0) size = contents.length - offset;
    if (size < header || offset + size > contents.length) break;
    if (type === "mdat") {
      hash.update(contents.subarray(offset + header, offset + size));
      found = true;
    }
    offset += size;
  }
  if (!found) throw new Error("The M4A fixture has no mdat atom");
  return hash.digest("hex");
}

export function createM4aFixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "vauta-m4a-e2e-"));
  const fixturePath = path.join(directory, "Golden M4A.m4a");
  const fixtureHex = readFileSync(new URL("../src-tauri/test-fixtures/m4a/aac.m4a.hex", import.meta.url), "utf8");
  writeFileSync(fixturePath, decodeHex(fixtureHex));
  const replacementArtwork = readFileSync(new URL("./replacement-artwork.png", import.meta.url));
  const replacementArtworkPath = path.join(directory, "Replacement artwork.png");
  writeFileSync(replacementArtworkPath, replacementArtwork);
  return {
    directory,
    fixturePath,
    fixturePaths: [fixturePath],
    replacementArtworkPath,
    mediaHash: mdatHash(fixturePath),
  };
}
