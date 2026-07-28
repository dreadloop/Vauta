import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function audioHash(audio) {
  return createHash("sha256").update(audio).digest("hex");
}

export function createFixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "vauta-e2e-"));
  const fixturePath = path.join(directory, "Golden Path.mp3");
  const frames = Buffer.concat([
    textFrame("TIT2", "Original title"),
    textFrame("TPE1", "Original artist"),
    textFrame("TALB", "Original album"),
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
  return { directory, fixturePath, audioHash: audioHash(audio) };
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
  for (let offset = 10; offset + 10 <= tagEnd;) {
    const id = contents.subarray(offset, offset + 4).toString("ascii");
    if (!id.trim() || id.includes("\0")) break;
    const sizeBytes = contents.subarray(offset + 4, offset + 8);
    const size = version === 4
      ? sizeBytes.reduce((value, byte) => (value << 7) | (byte & 0x7f), 0)
      : sizeBytes.readUInt32BE(0);
    const payload = contents.subarray(offset + 10, offset + 10 + size);
    if (id.startsWith("T") && payload.length) tags[id] = decodeText(payload);
    offset += 10 + size;
  }
  const footerSize = contents[5] & 0x10 ? 10 : 0;
  return {
    tags,
    audioHash: audioHash(contents.subarray(tagEnd + footerSize)),
  };
}

export function removeFixtureDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}
