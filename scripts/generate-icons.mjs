import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The installed Tauri CLI rasterizes SVGs; no separate graphics dependency is needed.
const root = fileURLToPath(new URL("../", import.meta.url));
const icons = path.join(root, "src-tauri", "icons");
const cli = path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
const temporary = await mkdtemp(path.join(os.tmpdir(), "vauta-icons-"));
function generate(source, output, sizes = []) {
  execFileSync(process.execPath, [cli, "icon", source, "--output", output, ...sizes.flatMap(size => ["--png", String(size)])], {
    cwd: root, stdio: "inherit",
  });
}

// An ICNS file is a list of typed images. The small artwork replaces the 16 and
// 32 point entries, where the full drawing's grooves blur together.
const smallIconTypes = new Set(["is32", "s8mk", "il32", "l8mk", "ic11", "ic12"]);
function icnsEntries(file) {
  const entries = new Map();
  for (let offset = 8; offset < file.length; offset += file.readUInt32BE(offset + 4)) {
    entries.set(file.toString("ascii", offset, offset + 4), file.subarray(offset, offset + file.readUInt32BE(offset + 4)));
  }
  return entries;
}
function combineIcns(large, small) {
  const smallEntries = icnsEntries(small);
  const body = Buffer.concat([...icnsEntries(large)].map(([type, entry]) => smallIconTypes.has(type) ? smallEntries.get(type) : entry));
  const header = Buffer.alloc(8);
  header.write("icns", "ascii");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

try {
  const mark = await readFile(path.join(icons, "signal-label.svg"), "utf8");
  const contents = mark.replace(/^<svg\b[^>]*>\s*/, "").replace(/\s*<\/svg>\s*$/, "");
  const source = path.join(temporary, "icon-source.svg");
  // Legacy macOS and frontend icons retain their inset; Icon Composer owns its tile.
  await writeFile(source, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <rect x="14" y="14" width="100" height="100" rx="24" fill="#191d21" />
  <svg x="14" y="14" width="100" height="100" viewBox="0 0 100 100">
${contents}
  </svg>
</svg>
`);
  const desktop = path.join(temporary, "desktop");
  generate(source, desktop);
  const additional = path.join(temporary, "additional");
  generate(source, additional, [64, 512]);
  const foreground = path.join(temporary, "foreground");
  generate(path.join(icons, "signal-label.svg"), foreground, [1024]);

  const windowsSource = path.join(temporary, "windows.svg");
  await writeFile(windowsSource, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <g transform="translate(64 64) scale(1.16) translate(-51 -50)">${contents}</g>
</svg>
`);
  const windows = path.join(temporary, "windows");
  generate(windowsSource, windows);

  // GNOME uses a solid flat face and a small front profile, without a macOS enclosure.
  const tag = contents.match(/<path\b[^>]*\bid="tag-face"[^>]*\/>/)?.[0];
  if (!tag) throw new Error("The editable app mark must contain a tag-face path.");
  const linuxContents = contents.replace(/<defs>[\s\S]*?<\/defs>\s*/, "").replace('fill="url(#tag-gradient)"', 'fill="#f7ba4a"');
  const profile = tag.replace('id="tag-face"', 'transform="translate(0 3)"').replace('fill="url(#tag-gradient)"', 'fill="#c96426"');
  const linuxSource = path.join(temporary, "linux.svg");
  await writeFile(linuxSource, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <g transform="translate(64 78) scale(1.16) translate(-51 -50)">${profile}${linuxContents}</g>
</svg>
`);
  const linux = path.join(temporary, "linux");
  const linuxSizes = [32, 64, 128, 256, 512];
  generate(linuxSource, linux, linuxSizes);

  const disk = path.join(temporary, "disk");
  generate(path.join(icons, "disk-image.svg"), disk);
  const smallDisk = path.join(temporary, "disk-small");
  generate(path.join(icons, "disk-image-small.svg"), smallDisk);
  await writeFile(path.join(icons, "disk-image.icns"), combineIcns(
    await readFile(path.join(disk, "icon.icns")), await readFile(path.join(smallDisk, "icon.icns"))));

  for (const name of ["32x32.png", "128x128.png", "128x128@2x.png", "icon.png", "icon.icns"]) {
    await copyFile(path.join(desktop, name), path.join(icons, name));
  }
  await copyFile(path.join(desktop, "icon.png"), path.join(icons, "icon-source.png"));
  await copyFile(path.join(additional, "64x64.png"), path.join(icons, "64x64.png"));
  await copyFile(path.join(additional, "512x512.png"), path.join(root, "app-icon-large.png"));
  await copyFile(path.join(foreground, "1024x1024.png"), path.join(icons, "GlassIcon.icon", "Assets", "Image.png"));
  await copyFile(path.join(windows, "icon.ico"), path.join(icons, "icon.ico"));
  await mkdir(path.join(icons, "linux"), { recursive: true });
  for (const size of linuxSizes) {
    await copyFile(path.join(linux, `${size}x${size}.png`), path.join(icons, "linux", `${size}x${size}.png`));
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
