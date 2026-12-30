import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertIconCatalog, assertProductionCommands, e2eCommands, publishedReleaseNotes, releaseEnvironment, replaceVolumeIcon, validateReleaseVersion, verifyAppIcon, writeIconCompilerWrapper } from "../scripts/release-macos.mjs";
import { iconCompilerEnvironment } from "../scripts/tauri-build.mjs";
import { assertReleasePrivacy } from "../scripts/publication-privacy.mjs";

test("release verification rejects a bundle without the modern icon catalog", async () => {
  const app = await mkdtemp(path.join(tmpdir(), "vauta-release-icon-"));
  try {
    await assert.rejects(verifyAppIcon(app), /icon catalog is missing.*Xcode 26/);
  } finally {
    await rm(app, {recursive: true, force: true});
  }
});

test("release icons require a catalog image matching the bundle reference", () => {
  const entries = [{AssetType: "Icon Image", Name: "Icon"}];
  assert.doesNotThrow(() => assertIconCatalog(entries, "Icon\n"));
  for (const [catalog, name] of [[[], "Icon"], [entries, ""], [entries, undefined],
    [entries, "OtherIcon"], [[{AssetType: "Image", Name: "Icon"}], "Icon"], [null, "Icon"]]) {
    assert.throws(() => assertIconCatalog(catalog, name), /modern app icon/);
  }
});

test("hosted release packaging selects an installed modern Xcode", async () => {
  const workflow = await readFile(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /runs-on: macos-26/);
  const developerDirectories = [...workflow.matchAll(/DEVELOPER_DIR: (\S+)/g)].map(match => match[1]);
  // Xcode 26.5 and 26.6 crash while compiling any Icon Composer file.
  assert.deepEqual(developerDirectories, Array(2).fill("/Applications/Xcode_26.4.1.app/Contents/Developer"));
  assert.match(workflow, /- run: npm run release:macos\s+env:\s+DEVELOPER_DIR:/);
  assert(workflow.indexOf("Check the icon compiler") < workflow.indexOf("- run: npm run check"),
    "The icon compiler check must precede the long test steps");
});

test("the release icon compiler wrapper reattaches standard input", { skip: process.platform === "win32" && "Windows files have no executable bit" }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "vauta-release-wrapper-"));
  try {
    const wrapper = await writeIconCompilerWrapper(directory);
    assert.equal(path.basename(wrapper), "actool", "The bundler resolves actool from PATH");
    assert.equal((await stat(wrapper)).mode & 0o111, 0o111);
    assert.equal(await readFile(wrapper, "utf8"), '#!/bin/sh\nexec /usr/bin/xcrun actool "$@" </dev/null\n');
    const release = await readFile(new URL("../scripts/release-macos.mjs", import.meta.url), "utf8");
    assert.match(release, /writeIconCompilerWrapper\(tools\);\s+env\.PATH = `\$\{tools\}\$\{path\.delimiter\}\$\{env\.PATH\}`;\s+run\("npm", \["run", "build"/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local builds reuse the release icon compiler wrapper on macOS", async () => {
  const input = { PATH: "/usr/bin:/bin" };
  const macos = await iconCompilerEnvironment(input, { platform: "darwin" });
  const [tools] = macos.environment.PATH.split(path.delimiter);
  try {
    assert.notEqual(tools, "/usr/bin");
    assert.equal(await readFile(path.join(tools, "actool"), "utf8"),
      '#!/bin/sh\nexec /usr/bin/xcrun actool "$@" </dev/null\n');
    assert.equal(input.PATH, "/usr/bin:/bin");
  } finally {
    await macos.cleanup();
  }
  await assert.rejects(stat(tools), "The wrapper directory must not outlive the build");
  const other = await iconCompilerEnvironment(input, { platform: "linux" });
  try {
    assert.equal(other.environment, input);
  } finally {
    await other.cleanup();
  }
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts.build, "node scripts/tauri-build.mjs");
  const launcher = await readFile(new URL("../scripts/tauri-build.mjs", import.meta.url), "utf8");
  assert.match(launcher, /"build", \.\.\.process\.argv\.slice\(2\)/);
});

test("production binary checks cover every e2e-gated native command", async () => {
  const commands = [];
  // Scan every native module, so a command added in a new module is covered.
  const directory = new URL("../src-tauri/src/", import.meta.url);
  for (const module of (await readdir(directory)).filter(name => name.endsWith(".rs"))) {
    const source = await readFile(new URL(module, directory), "utf8");
    for (const match of source.matchAll(/((?:#\[[^\n]+\]\s*)+)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/g)) {
      if (match[1].includes('#[tauri::command]') && /#\[cfg\([^\n]*feature = "e2e"/.test(match[1])) commands.push(match[2]);
    }
  }
  assert(commands.length > 0, "No e2e commands found in native modules");
  assert.deepEqual([...e2eCommands].sort(), commands.sort());
  for (const command of commands) {
    assert.throws(() => assertProductionCommands(Buffer.from(`\0${command}\0`)), /test-only commands/);
  }
  assert.doesNotThrow(() => assertProductionCommands(Buffer.from("save_tracks\0get_zoom\0")));
});

test("the release disk image gets its own volume icon and keeps its other files", {
  skip: process.platform !== "darwin" && "Disk images need macOS",
}, async () => {
  const work = await mkdtemp(path.join(tmpdir(), "vauta-volume-icon-"));
  const hdiutil = (...args) => execFileSync("/usr/bin/hdiutil", args, { stdio: "pipe" });
  const icon = new URL("../src-tauri/icons/disk-image.icns", import.meta.url);
  const build = async (name, files) => {
    const source = path.join(work, name);
    await mkdir(source);
    for (const [file, contents] of Object.entries(files)) await writeFile(path.join(source, file), contents);
    const image = path.join(work, `${name}.dmg`);
    // hdiutil create takes several seconds for each image; makehybrid does not.
    hdiutil("makehybrid", "-quiet", "-hfs", "-hfs-volume-name", "Vauta test", "-o", image, source);
    return image;
  };
  try {
    // The old icon is longer than the new one, so leftover bytes would show.
    const image = await build("complete", { ".VolumeIcon.icns": Buffer.alloc(1_000_000, 7), "notes.txt": "kept" });
    await replaceVolumeIcon(image, icon);
    const mount = path.join(work, "mount");
    await mkdir(mount);
    hdiutil("attach", "-readonly", "-nobrowse", "-noautoopen", "-quiet", "-mountpoint", mount, image);
    try {
      // Compare as booleans: printing the difference between large files takes minutes.
      assert((await readFile(path.join(mount, ".VolumeIcon.icns"))).equals(await readFile(icon)), "The volume icon was not replaced");
      assert.equal(await readFile(path.join(mount, "notes.txt"), "utf8"), "kept");
    } finally {
      hdiutil("detach", "-quiet", "-force", mount);
    }
    const plain = await build("plain", { "notes.txt": "kept" });
    const before = await readFile(plain);
    await assert.rejects(replaceVolumeIcon(plain, icon), /no volume icon to replace/);
    assert((await readFile(plain)).equals(before), "A failed replacement must leave the image unchanged");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("the disk image icon uses the app's note at every size", async () => {
  const read = name => readFile(new URL(`../src-tauri/icons/${name}`, import.meta.url), "utf8");
  const note = (await read("signal-label.svg")).match(/<path fill="#191d21"[^>]* d="([^"]+)"/)[1];
  for (const name of ["disk-image.svg", "disk-image-small.svg"]) assert((await read(name)).includes(note), name);
});

test("release versions reject mismatched tags and path-like input", () => {
  assert.equal(validateReleaseVersion("1.0.0", "v1.0.0"), "1.0.0");
  assert.equal(validateReleaseVersion("1.0.0"), "1.0.0");
  for (const value of ["../1.0.0", "1.0", "1.0.0-beta", "1.0.0/extra", ""]) {
    assert.throws(() => validateReleaseVersion(value));
  }
  assert.throws(() => validateReleaseVersion("1.0.0", "v0.1.0"));
});

test("published release notes link to repository files at the release tag", async () => {
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const notes = publishedReleaseNotes(
    await readFile(new URL(`../docs/releases/${version}.md`, import.meta.url), "utf8"), version);
  assert.match(notes, new RegExp(`\\]\\(https://github\\.com/dreadloop/Vauta/blob/v${version}/CHANGELOG\\.md#`));
  assert.doesNotMatch(notes, /\]\((?!https:\/\/|#)/);
});

test("ad hoc releases cannot inherit Apple credentials or alternate build configuration", () => {
  const input = {
    PATH: "/usr/bin", APPLE_ID: "test@example.invalid", APPLE_PASSWORD: "test-only",
    APPLE_CERTIFICATE: "test-only", APPLE_CERTIFICATE_PASSWORD: "test-only",
    APPLE_TEAM_ID: "test-only", APPLE_API_ISSUER: "test-only", APPLE_API_KEY: "test-only",
    APPLE_API_KEY_PATH: "/test-only", APPLE_SIGNING_IDENTITY: "test-only",
    TAURI_CONFIG: "test-only", CARGO_TARGET_DIR: "/test-only",
  };
  const result = releaseEnvironment(input);
  assert.equal(result.PATH, "/usr/bin");
  assert.equal(result.APPLE_SIGNING_IDENTITY, "-");
  for (const key of Object.keys(input).filter(key => !["PATH", "APPLE_SIGNING_IDENTITY"].includes(key))) {
    assert.equal(result[key], undefined, key);
  }
  assert.equal(input.APPLE_SIGNING_IDENTITY, "test-only");
});

test("release compilation replaces inherited flags and maps private paths, including spaces", () => {
  const result = releaseEnvironment({ RUSTFLAGS: "--cfg e2e", CARGO_ENCODED_RUSTFLAGS: "--cfg=e2e" }, {
    home: "/home/build user", temporary: "/private/var/folders/build session",
    projectRoot: "/home/build user/Project Folder",
  });
  assert.equal(result.RUSTFLAGS, undefined);
  assert.deepEqual(result.CARGO_ENCODED_RUSTFLAGS.split("\x1f"), [
    "--remap-path-prefix=/home/build user=/build/host",
    "--remap-path-prefix=/private/var/folders/build session=/build/temp",
    "--remap-path-prefix=/home/build user/Project Folder=/build/vauta",
  ]);
});

test("release privacy rejects private paths in binary strings and image metadata", () => {
  for (const value of ["/Users/builder/project/src/lib.rs", "/home/builder/.cargo/source.rs",
    "C:\\Users\\builder\\project", "/private/var/folders/build-session/file", "/custom/build-root/file"]) {
    for (const encoding of ["utf8", "utf16le"]) {
      assert.throws(() => assertReleasePrivacy(Buffer.from(`\0${value}\0`, encoding), ["/custom/build-root"]), /private build path/);
    }
  }
  assert.doesNotThrow(() => assertReleasePrivacy(Buffer.from("/build/vauta/src/lib.rs\0/rustc/compiler/library")));
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  for (const type of ["caBX", "eXIf", "tEXt", "iTXt", "zTXt", "tIME"]) {
    const chunk = Buffer.alloc(12);
    chunk.write(type, 4, "ascii");
    assert.throws(() => assertReleasePrivacy(Buffer.concat([signature, chunk])), /identifying image metadata/);
  }
  assert.throws(() => assertReleasePrivacy(Buffer.concat([signature, Buffer.alloc(3)])), /malformed PNG/);
});

test("project artwork contains no identifying image metadata or private build paths", async () => {
  const files = [new URL("../app-icon-large.png", import.meta.url), new URL("../e2e/original-artwork.png", import.meta.url),
    new URL("../e2e/replacement-artwork.png", import.meta.url)];
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
      if (entry.isDirectory()) await collect(file);
      else if (entry.name.endsWith(".png")) files.push(file);
    }
  }
  await collect(new URL("../src-tauri/icons/", import.meta.url));
  for (const file of files) assertReleasePrivacy(await readFile(file));
});
