import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function decodeHex(contents) {
  return Buffer.from(contents.replace(/\s+/g, ""), "hex");
}

function contentHash(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function atoms(contents, start = 0, end = contents.length) {
  const result = [];
  for (let offset = start; offset + 8 <= end;) {
    const shortSize = contents.readUInt32BE(offset);
    const type = contents.subarray(offset + 4, offset + 8).toString("latin1");
    let size = shortSize;
    let headerSize = 8;
    if (shortSize === 1) {
      if (offset + 16 > end) break;
      size = Number(contents.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (shortSize === 0) size = end - offset;
    if (size < headerSize || offset + size > end) break;
    result.push({ type, start: offset, end: offset + size, dataStart: offset + headerSize });
    offset += size;
  }
  return result;
}

function child(contents, parent, type, metadataHeader = false) {
  return atoms(contents, parent.dataStart + (metadataHeader ? 4 : 0), parent.end)
    .find(atom => atom.type === type);
}

function imageDimensions(data) {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  for (let offset = 2; offset + 9 < data.length;) {
    if (data[offset] !== 0xff) break;
    const marker = data[offset + 1];
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) };
    }
    offset += marker === 0xd8 || marker === 0xd9 ? 2 : 2 + data.readUInt16BE(offset + 2);
  }
  return null;
}

export function readM4aFixture(filePath) {
  const contents = readFileSync(filePath);
  const moov = atoms(contents).find(atom => atom.type === "moov");
  const udta = moov && child(contents, moov, "udta");
  const meta = udta && child(contents, udta, "meta");
  const ilst = meta && child(contents, meta, "ilst", true);
  const tags = {};
  const artwork = [];
  // Tags use ID3 frame IDs so journeys compare every format the same way.
  // Several values join with NUL, as ID3v2.4 stores them.
  const textKeys = new Map([
    ["©nam", "TIT2"], ["©ART", "TPE1"], ["aART", "TPE2"],
    ["©alb", "TALB"], ["©gen", "TCON"], ["©day", "TDRC"], ["©wrt", "TCOM"],
  ]);
  for (const item of ilst ? atoms(contents, ilst.dataStart, ilst.end) : []) {
    const data = child(contents, item, "data");
    if (!data || data.dataStart + 8 > data.end) continue;
    const payload = contents.subarray(data.dataStart + 8, data.end);
    const tagKey = textKeys.get(item.type);
    if (tagKey) {
      tags[tagKey] = atoms(contents, item.dataStart, item.end)
        .filter(atom => atom.type === "data" && atom.dataStart + 8 <= atom.end)
        .map(atom => contents.subarray(atom.dataStart + 8, atom.end).toString("utf8"))
        .join("\0");
    }
    if (item.type === "cpil" && payload[0] === 1) tags.TCMP = "1";
    if (item.type === "trkn" && payload.length >= 8) {
      const number = payload.readUInt16BE(2);
      const total = payload.readUInt16BE(4);
      tags.TRCK = total ? `${number}/${total}` : String(number);
    }
    if (item.type === "covr") {
      // One covr item holds every image, each in its own data atom.
      for (const atom of atoms(contents, item.dataStart, item.end)) {
        if (atom.type !== "data" || atom.dataStart + 8 > atom.end) continue;
        const image = contents.subarray(atom.dataStart + 8, atom.end);
        artwork.push({
          mimeType: (contents.readUInt32BE(atom.dataStart) & 0xffffff) === 14 ? "image/png" : "image/jpeg",
          hash: contentHash(image),
          dimensions: imageDimensions(image),
        });
      }
    }
  }
  return { tags, artwork, audioHash: mdatHash(filePath) };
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

export function createM4aFixture({ codec = "aac", withArtwork = false, withFilenameConflict = false, batchSize = 1 } = {}) {
  const directory = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "vauta-m4a-e2e-"));
  const fixturePath = path.join(directory, "Golden Path.m4a");
  const fixtureHex = readFileSync(new URL(`../src-tauri/test-fixtures/m4a/${codec}.m4a.hex`, import.meta.url), "utf8");
  const fixtureBytes = decodeHex(fixtureHex);
  writeFileSync(fixturePath, fixtureBytes);
  const replacementArtwork = readFileSync(new URL("./replacement-artwork.png", import.meta.url));
  const replacementArtworkPath = path.join(directory, "Replacement artwork.png");
  writeFileSync(replacementArtworkPath, replacementArtwork);
  const fixturePaths = [fixturePath];
  const original = readM4aFixture(fixturePath);
  const trackFixtures = [{ path: fixturePath, audioHash: original.audioHash, tags: original.tags }];
  for (let index = 1; index < batchSize; index += 1) {
    const extraPath = path.join(directory, `Batch ${index + 1}.m4a`);
    writeFileSync(extraPath, fixtureBytes);
    fixturePaths.push(extraPath);
    trackFixtures.push({ path: extraPath, audioHash: original.audioHash, tags: original.tags });
  }
  const conflictPath = path.join(directory, "Existing Track.m4a");
  if (withFilenameConflict) writeFileSync(conflictPath, fixtureBytes);
  const originalArtwork = readFileSync(new URL("./original-artwork.png", import.meta.url));
  const originalArtworkPath = path.join(directory, "Original artwork.png");
  if (withArtwork) writeFileSync(originalArtworkPath, originalArtwork);
  return {
    format: "m4a",
    codec,
    extension: "m4a",
    directory,
    fixturePath,
    fixturePaths,
    trackFixtures,
    conflictPath,
    replacementArtworkPath,
    originalArtworkPath: withArtwork ? originalArtworkPath : null,
    originalArtworkHash: withArtwork ? contentHash(originalArtwork) : null,
    seedArtwork: withArtwork,
    seedDistinctBatchMetadata: batchSize > 1,
    audioHash: original.audioHash,
    mediaHash: original.audioHash,
    conflictAudioHash: withFilenameConflict ? original.audioHash : null,
    conflictTags: withFilenameConflict ? original.tags : null,
    read: readM4aFixture,
  };
}
