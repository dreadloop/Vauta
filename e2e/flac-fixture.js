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

function metadataBlocks(contents) {
  if (!contents.subarray(0, 4).equals(Buffer.from("fLaC"))) throw new Error("Invalid FLAC fixture");
  const blocks = [];
  let offset = 4;
  while (offset + 4 <= contents.length) {
    const isLast = (contents[offset] & 0x80) !== 0;
    const type = contents[offset] & 0x7f;
    const length = contents.readUIntBE(offset + 1, 3);
    const start = offset + 4;
    const end = start + length;
    if (end > contents.length) throw new Error("Truncated FLAC metadata block");
    blocks.push({ type, start, end });
    offset = end;
    if (isLast) return { blocks, audioOffset: offset };
  }
  throw new Error("FLAC fixture has no final metadata block");
}

function readVorbisComments(contents, block) {
  let offset = block.start;
  const vendorLength = contents.readUInt32LE(offset);
  offset += 4 + vendorLength;
  const count = contents.readUInt32LE(offset);
  offset += 4;
  const comments = new Map();
  for (let index = 0; index < count; index += 1) {
    const length = contents.readUInt32LE(offset);
    offset += 4;
    const comment = contents.subarray(offset, offset + length).toString("utf8");
    offset += length;
    const equals = comment.indexOf("=");
    if (equals < 0) continue;
    const key = comment.slice(0, equals).toUpperCase();
    const values = comments.get(key) ?? [];
    values.push(comment.slice(equals + 1));
    comments.set(key, values);
  }
  return comments;
}

function readPicture(contents, block) {
  let offset = block.start;
  const pictureType = contents.readUInt32BE(offset);
  offset += 4;
  const mimeLength = contents.readUInt32BE(offset);
  offset += 4;
  const mimeType = contents.subarray(offset, offset + mimeLength).toString("utf8");
  offset += mimeLength;
  const descriptionLength = contents.readUInt32BE(offset);
  offset += 4 + descriptionLength;
  const width = contents.readUInt32BE(offset);
  const height = contents.readUInt32BE(offset + 4);
  offset += 16;
  const dataLength = contents.readUInt32BE(offset);
  offset += 4;
  const data = contents.subarray(offset, offset + dataLength);
  return {
    pictureType,
    mimeType,
    hash: contentHash(data),
    dimensions: width && height ? { width, height } : imageDimensions(data),
  };
}

export function readFlacFixture(filePath) {
  const contents = readFileSync(filePath);
  const { blocks, audioOffset } = metadataBlocks(contents);
  const comments = blocks.find(block => block.type === 4);
  const values = comments ? readVorbisComments(contents, comments) : new Map();
  // Tags use ID3 frame IDs so journeys compare every format the same way.
  // Several values join with NUL, as ID3v2.4 stores them.
  const tags = {};
  for (const [key, target] of [
    ["TITLE", "TIT2"], ["ARTIST", "TPE1"], ["ALBUMARTIST", "TPE2"],
    ["ALBUM", "TALB"], ["GENRE", "TCON"], ["TRACKNUMBER", "TRCK"],
    ["DATE", "TDRC"], ["COMPOSER", "TCOM"], ["COMPILATION", "TCMP"],
  ]) {
    const value = values.get(key)?.join("\0");
    if (value !== undefined) tags[target] = value;
  }
  return {
    tags,
    artwork: blocks.filter(block => block.type === 6).map(block => readPicture(contents, block)),
    audioHash: contentHash(contents.subarray(audioOffset)),
  };
}

export function createFlacFixture({ withArtwork = false, withFilenameConflict = false, batchSize = 1 } = {}) {
  const directory = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "vauta-flac-e2e-"));
  const fixturePath = path.join(directory, "Golden Path.flac");
  const fixtureHex = readFileSync(new URL("../src-tauri/test-fixtures/flac/tagged.flac.hex", import.meta.url), "utf8");
  const fixtureBytes = decodeHex(fixtureHex);
  writeFileSync(fixturePath, fixtureBytes);
  const replacementArtwork = readFileSync(new URL("./replacement-artwork.png", import.meta.url));
  const replacementArtworkPath = path.join(directory, "Replacement artwork.png");
  writeFileSync(replacementArtworkPath, replacementArtwork);
  const fixturePaths = [fixturePath];
  const original = readFlacFixture(fixturePath);
  const trackFixtures = [{ path: fixturePath, audioHash: original.audioHash, tags: original.tags }];
  for (let index = 1; index < batchSize; index += 1) {
    const extraPath = path.join(directory, `Batch ${index + 1}.flac`);
    writeFileSync(extraPath, fixtureBytes);
    fixturePaths.push(extraPath);
    trackFixtures.push({ path: extraPath, audioHash: original.audioHash, tags: original.tags });
  }
  const conflictPath = path.join(directory, "Existing Track.flac");
  if (withFilenameConflict) writeFileSync(conflictPath, fixtureBytes);
  return {
    format: "flac",
    extension: "flac",
    directory,
    fixturePath,
    fixturePaths,
    trackFixtures,
    conflictPath,
    replacementArtworkPath,
    originalArtworkPath: null,
    originalArtworkHash: withArtwork ? original.artwork.find(picture => picture.pictureType === 3)?.hash : null,
    initialArtworkCount: withArtwork ? original.artwork.length : 0,
    seedArtwork: false,
    seedDistinctBatchMetadata: batchSize > 1,
    audioHash: original.audioHash,
    mediaHash: original.audioHash,
    conflictAudioHash: withFilenameConflict ? original.audioHash : null,
    conflictTags: withFilenameConflict ? original.tags : null,
    read: readFlacFixture,
  };
}
