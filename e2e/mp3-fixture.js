import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function synchsafe(value) {
  return Buffer.from([
    (value >>> 21) & 0x7f,
    (value >>> 14) & 0x7f,
    (value >>> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function textFrame(id, value) {
  const payload = Buffer.concat([Buffer.from([3]), Buffer.from(value, "utf8")]);
  return Buffer.concat([
    Buffer.from(id, "ascii"),
    synchsafe(payload.length),
    Buffer.from([0, 0]),
    payload,
  ]);
}

function binaryFrame(id, payload) {
  return Buffer.concat([
    Buffer.from(id, "ascii"),
    synchsafe(payload.length),
    Buffer.from([0, 0]),
    payload,
  ]);
}

function pictureFrame(data, mimeType) {
  return binaryFrame("APIC", Buffer.concat([
    Buffer.from([3]),
    Buffer.from(`${mimeType}\0`, "utf8"),
    Buffer.from([3, 0]),
    data,
  ]));
}

function audioHash(audio) {
  return createHash("sha256").update(audio).digest("hex");
}

export function createFixture({ withArtwork = false, withFilenameConflict = false, withImportDetails = false, withAppleMetadata = false, batchSize = 1 } = {}) {
  const directory = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), "vauta-e2e-"));
  const fixturePath = path.join(directory, "Golden Path.mp3");
  const originalArtwork = withArtwork
    ? readFileSync(new URL("./original-artwork.png", import.meta.url))
    : null;
  const replacementArtwork = readFileSync(new URL("./replacement-artwork.png", import.meta.url));
  const replacementArtworkPath = path.join(directory, "Replacement artwork.png");
  writeFileSync(replacementArtworkPath, replacementArtwork);
  const frames = Buffer.concat([
    textFrame("TIT2", "Original title"),
    textFrame("TPE1", "Original artist"),
    textFrame("TALB", "Original album"),
    ...(withAppleMetadata ? [
      textFrame("TPE2", "Original album artist"),
      textFrame("TCON", "Original genre"),
      textFrame("TRCK", "3/12"),
    ] : []),
    ...(originalArtwork ? [pictureFrame(originalArtwork, "image/png")] : []),
  ]);
  const header = Buffer.concat([
    Buffer.from("ID3", "ascii"),
    Buffer.from([4, 0, 0]),
    synchsafe(frames.length),
  ]);
  const audio = Buffer.from(Array.from({ length: 256 }, (_, index) => (
    [0xff, 0xfb, 0x90, 0x64, index & 0xff, (index + 1) & 0xff]
  )).flat());
  writeFileSync(fixturePath, Buffer.concat([header, frames, audio]));
  const fixturePaths = [fixturePath];
  const trackFixtures = [{
    path: fixturePath,
    audioHash: audioHash(audio),
    tags: {
      TIT2: "Original title",
      TPE1: "Original artist",
      TALB: "Original album",
      ...(withAppleMetadata ? { TPE2: "Original album artist", TCON: "Original genre", TRCK: "3/12" } : {}),
    },
  }];
  for (let index = 1; index < batchSize; index += 1) {
    const number = index + 1;
    const extraPath = path.join(directory, `Batch ${number}.mp3`);
    const extraFrames = Buffer.concat([
      textFrame("TIT2", `Title ${number}`),
      textFrame("TPE1", `Artist ${number}`),
      textFrame("TALB", `Album ${number}`),
    ]);
    const extraHeader = Buffer.concat([
      Buffer.from("ID3", "ascii"),
      Buffer.from([4, 0, 0]),
      synchsafe(extraFrames.length),
    ]);
    const extraAudio = Buffer.from(Array.from({ length: 128 + index * 32 }, (_, offset) => (
      [0xff, 0xfb, 0x90, 0x64, (offset + index * 37) & 0xff, (offset + index) & 0xff]
    )).flat());
    writeFileSync(extraPath, Buffer.concat([extraHeader, extraFrames, extraAudio]));
    fixturePaths.push(extraPath);
    trackFixtures.push({
      path: extraPath,
      audioHash: audioHash(extraAudio),
      tags: { TIT2: `Title ${number}`, TPE1: `Artist ${number}`, TALB: `Album ${number}` },
    });
  }
  const conflictPath = path.join(directory, "Existing Track.mp3");
  let conflictAudioHash = null;
  if (withFilenameConflict) {
    const conflictFrames = Buffer.concat([
      textFrame("TIT2", "Existing destination"),
      textFrame("TPE1", "Other artist"),
      textFrame("TALB", "Other album"),
    ]);
    const conflictHeader = Buffer.concat([
      Buffer.from("ID3", "ascii"),
      Buffer.from([4, 0, 0]),
      synchsafe(conflictFrames.length),
    ]);
    const conflictAudio = Buffer.from(Array.from({ length: 128 }, (_, index) => (
      [0xff, 0xfb, 0x90, 0x64, (255 - index) & 0xff, index & 0xff]
    )).flat());
    conflictAudioHash = audioHash(conflictAudio);
    writeFileSync(conflictPath, Buffer.concat([conflictHeader, conflictFrames, conflictAudio]));
  }
  const malformedPath = path.join(directory, "Broken tags.mp3");
  const unsupportedPaths = [
    path.join(directory, "Unsupported audio.m4a"),
    path.join(directory, "Unsupported audio.wav"),
  ];
  if (withImportDetails) {
    if (process.platform !== "win32") {
      symlinkSync(fixturePath, path.join(directory, "Linked audio.mp3"));
      symlinkSync(path.join(directory, "Missing target.mp3"), path.join(directory, "Dangling audio.mp3"));
    }
    writeFileSync(malformedPath, Buffer.from("ID3\x04\x00\x01\x00\x00\x00\x00invalid header flags", "binary"));
    unsupportedPaths.forEach(unsupportedPath => writeFileSync(unsupportedPath, "e2e unsupported audio fixture"));
    writeFileSync(path.join(directory, ".DS_Store"), "hidden metadata");
    writeFileSync(path.join(directory, "._Track.mp3"), "hidden AppleDouble metadata");
    writeFileSync(path.join(directory, "Thumbs.db"), "Windows thumbnail metadata");
    writeFileSync(path.join(directory, "EHTHUMBS.DB"), "Windows thumbnail metadata");
    writeFileSync(path.join(directory, "Desktop.INI"), "Windows folder metadata");
    const hiddenDirectory = path.join(directory, ".metadata");
    mkdirSync(hiddenDirectory);
    writeFileSync(path.join(hiddenDirectory, "Hidden.mp3"), Buffer.concat([header, frames, audio]));
    for (const ignoredDirectoryName of ["__MACOSX", "@eaDir"]) {
      const ignoredDirectory = path.join(directory, ignoredDirectoryName);
      mkdirSync(ignoredDirectory);
      writeFileSync(path.join(ignoredDirectory, "Hidden.mp3"), Buffer.concat([header, frames, audio]));
    }
    fixturePaths.splice(0, fixturePaths.length, directory);
  }
  return {
    format: "mp3",
    extension: "mp3",
    directory,
    fixturePath,
    fixturePaths,
    trackFixtures,
    conflictPath,
    replacementArtworkPath,
    audioHash: audioHash(audio),
    conflictAudioHash,
    conflictTags: withFilenameConflict ? { TIT2: "Existing destination", TPE1: "Other artist", TALB: "Other album" } : null,
    originalArtworkHash: originalArtwork ? audioHash(originalArtwork) : null,
    malformedPath,
    unsupportedPaths,
    read: readFixture,
  };
}

function decodeText(payload) {
  const encoding = payload[0];
  const body = payload.subarray(1);
  if (encoding === 0) return body.toString("latin1").replace(/\0+$/, "");
  if (encoding === 3) return body.toString("utf8").replace(/\0+$/, "");
  const littleEndian = encoding === 1 && body[0] === 0xff && body[1] === 0xfe;
  const content = encoding === 1 ? body.subarray(2) : body;
  const bytes = littleEndian ? content : Buffer.from(content);
  if (!littleEndian) {
    for (let index = 0; index + 1 < bytes.length; index += 2) {
      [bytes[index], bytes[index + 1]] = [bytes[index + 1], bytes[index]];
    }
  }
  return bytes.toString("utf16le").replace(/\0+$/, "");
}

export function readFixture(fixturePath) {
  const contents = readFileSync(fixturePath);
  if (contents.subarray(0, 3).toString("ascii") !== "ID3") {
    return { tags: {}, audioHash: audioHash(contents) };
  }

  const tagSize = contents.subarray(6, 10)
    .reduce((size, byte) => (size << 7) | (byte & 0x7f), 0);
  const tagEnd = 10 + tagSize;
  const version = contents[3];
  const tags = {};
  const artwork = [];
  for (let offset = 10; offset + 10 <= tagEnd;) {
    const id = contents.subarray(offset, offset + 4).toString("ascii");
    if (!id.trim() || id.includes("\0")) break;
    const sizeBytes = contents.subarray(offset + 4, offset + 8);
    const size = version === 4
      ? sizeBytes.reduce((value, byte) => (value << 7) | (byte & 0x7f), 0)
      : sizeBytes.readUInt32BE(0);
    const payload = contents.subarray(offset + 10, offset + 10 + size);
    if (id.startsWith("T") && payload.length) tags[id] = decodeText(payload);
    if (id === "APIC" && payload.length) {
      const mimeEnd = payload.indexOf(0, 1);
      const imageStart = [
        payload.indexOf(Buffer.from([0xff, 0xd8, 0xff]), mimeEnd + 2),
        payload.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeEnd + 2),
      ].filter(index => index >= 0).sort((left, right) => left - right)[0];
      if (mimeEnd >= 0 && imageStart !== undefined) {
        const data = payload.subarray(imageStart);
        artwork.push({
          mimeType: payload.subarray(1, mimeEnd).toString("latin1"),
          hash: audioHash(data),
          dimensions: imageDimensions(data),
        });
      }
    }
    offset += 10 + size;
  }
  const footerSize = contents[5] & 0x10 ? 10 : 0;
  return {
    tags,
    artwork,
    audioHash: audioHash(contents.subarray(tagEnd + footerSize)),
  };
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
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2;
    } else {
      offset += 2 + data.readUInt16BE(offset + 2);
    }
  }
  return null;
}

export function removeFixtureDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}
