const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const identifyingPngChunks = new Set(["caBX", "eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);

export function assertReleasePrivacy(bytes, privatePaths = []) {
  for (const encoding of ["utf8", "utf16le"]) {
    const text = bytes.toString(encoding);
    if (/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\|\/private\/var\/folders\/)/i.test(text)
      || privatePaths.some(value => value && text.includes(value))) {
      throw new Error("The release contains a private build path.");
    }
  }
  if (!bytes.subarray(0, 8).equals(pngSignature)) return;
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw new Error("The release contains a malformed PNG.");
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (offset + length + 12 > bytes.length) throw new Error("The release contains a malformed PNG.");
    if (identifyingPngChunks.has(type)) throw new Error("The release contains identifying image metadata.");
    offset += length + 12;
  }
}
