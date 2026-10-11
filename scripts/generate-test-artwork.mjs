import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temporary = await mkdtemp(path.join(os.tmpdir(), "vauta-test-artwork-"));
const cli = path.join(root, "node_modules/@tauri-apps/cli/tauri.js");

try {
  for (const [name, size] of [["original", 32], ["replacement", 96]]) {
    const output = path.join(temporary, name);
    execFileSync(process.execPath, [cli, "icon", path.join(root, `e2e/artwork-source/${name}.svg`),
      "--output", output, "--png", String(size)], { cwd: root, stdio: "inherit" });
    await copyFile(path.join(output, `${size}x${size}.png`), path.join(root, `e2e/${name}-artwork.png`));
  }

  const original = await readFile(path.join(root, "e2e/original-artwork.png"));
  assert.equal(original.readUInt32BE(16), 32);
  assert.equal(original.readUInt32BE(20), 32);
  assert.equal(original[24], 8);
  assert.equal(original[25], 6, "FLAC picture depth requires an RGBA PNG");
  const fixture = path.join(root, "src-tauri/test-fixtures/flac/tagged.flac.hex");
  const contents = Buffer.from((await readFile(fixture, "utf8")).replace(/\s+/g, ""), "hex");
  assert.equal(contents.subarray(0, 4).toString(), "fLaC");
  const blocks = [contents.subarray(0, 4)];
  const pictureTypes = [];
  let offset = 4;
  let complete = false;
  while (offset + 4 <= contents.length) {
    const header = Buffer.from(contents.subarray(offset, offset + 4));
    const end = offset + 4 + header.readUIntBE(1, 3);
    assert(end <= contents.length, "Truncated FLAC metadata");
    let payload = contents.subarray(offset + 4, end);
    if ((header[0] & 0x7f) === 6) {
      pictureTypes.push(payload.readUInt32BE(0));
      const mimeLength = payload.readUInt32BE(4);
      assert.equal(payload.subarray(8, 8 + mimeLength).toString(), "image/png");
      const descriptionOffset = 8 + mimeLength;
      const dimensionsOffset = descriptionOffset + 4 + payload.readUInt32BE(descriptionOffset);
      assert.equal(payload.readUInt32BE(dimensionsOffset), 32);
      assert.equal(payload.readUInt32BE(dimensionsOffset + 4), 32);
      const lengthOffset = dimensionsOffset + 16;
      assert.equal(lengthOffset + 4 + payload.readUInt32BE(lengthOffset), payload.length);
      // Retain picture type, description, dimensions, depth, and palette fields.
      const prefix = Buffer.from(payload.subarray(0, lengthOffset + 4));
      prefix.writeUInt32BE(original.length, lengthOffset);
      payload = Buffer.concat([prefix, original]);
      header.writeUIntBE(payload.length, 1, 3);
    }
    blocks.push(header, payload);
    offset = end;
    if (header[0] & 0x80) { complete = true; break; }
  }
  assert(complete, "FLAC metadata has no final block");
  assert.deepEqual(pictureTypes, [3, 4]);
  // Preserve every audio frame and all non-picture metadata without re-encoding.
  blocks.push(contents.subarray(offset));
  const hex = Buffer.concat(blocks).toString("hex");
  await writeFile(fixture, hex.match(/.{1,128}/g).join("\n") + "\n");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
