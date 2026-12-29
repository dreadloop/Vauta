import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertReleasePrivacy } from "./publication-privacy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const e2eCommands = Object.freeze([
  "dispatch_e2e_menu_key",
  "force_activate_window",
  "get_e2e_document_edited",
  "get_e2e_window_controls",
  "get_e2e_window_geometry",
  "get_e2e_zoom_menu",
  "set_e2e_artwork_drag_hint",
  "set_e2e_artwork_zoom",
  "set_e2e_commit_failure",
  "set_e2e_cover_export_path",
  "set_e2e_drop_paths",
  "set_e2e_file_clipboard",
  "set_e2e_fullscreen",
  "set_e2e_minimum_size",
  "set_e2e_save_delay",
  "set_e2e_window_geometry",
  "set_e2e_zoom_window_size",
]);

export function assertProductionCommands(binary) {
  for (const command of e2eCommands) {
    if (binary.includes(Buffer.from(command))) throw new Error("The release contains test-only commands.");
  }
}

export function assertIconCatalog(entries, name) {
  if (typeof name !== "string" || !name.trim() || !Array.isArray(entries)
    || !entries.some(entry => entry.AssetType === "Icon Image" && entry.Name === name.trim())) {
    throw new Error("The modern app icon is missing from its catalog or its bundle reference is incorrect.");
  }
}

export async function verifyAppIcon(app) {
  const catalogPath = path.join(app, "Contents", "Resources", "Assets.car");
  const catalog = await readFile(catalogPath)
    .catch(() => { throw new Error("The modern app icon catalog is missing. Build with Xcode 26 or newer."); });
  const name = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIconName",
    path.join(app, "Contents", "Info.plist")], { encoding: "utf8" });
  if (!catalog.length || name.status !== 0) {
    throw new Error("The modern app icon catalog is empty or its bundle reference is incorrect.");
  }
  const entries = execFileSync("/usr/bin/assetutil", ["--info", catalogPath], { encoding: "utf8" });
  assertIconCatalog(JSON.parse(entries), name.stdout);
}

// The Tauri bundler starts actool with standard input closed, and the icon
// compiler then cannot read an Icon Composer file. Put a wrapper first on PATH
// that reattaches standard input and delegates to the selected Xcode.
export async function writeIconCompilerWrapper(directory) {
  const wrapper = path.join(directory, "actool");
  await writeFile(wrapper, '#!/bin/sh\nexec /usr/bin/xcrun actool "$@" </dev/null\n', { mode: 0o755 });
  return wrapper;
}

export function validateReleaseVersion(version, tag) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("A release needs a three-part numeric version.");
  if (tag && tag !== `v${version}`) throw new Error(`Tag ${tag} does not match version ${version}.`);
  return version;
}

// Relative links do not resolve on a GitHub release page.
export function publishedReleaseNotes(notes, version) {
  return notes.replaceAll("](../../", `](https://github.com/dreadloop/Vauta/blob/v${version}/`);
}

export function releaseEnvironment(environment, {
  home = homedir(), temporary = tmpdir(), projectRoot = root,
} = {}) {
  const result = { ...environment, APPLE_SIGNING_IDENTITY: "-" };
  for (const key of [
    "APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_ID", "APPLE_PASSWORD",
    "APPLE_TEAM_ID", "APPLE_API_ISSUER", "APPLE_API_KEY", "APPLE_API_KEY_PATH",
    "TAURI_CONFIG", "CARGO_TARGET_DIR", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS",
  ]) delete result[key];
  const mappings = [[home, "/build/host"], [temporary, "/build/temp"],
    [environment.CARGO_HOME, "/build/cargo"], [environment.RUSTUP_HOME, "/build/rustup"],
    [projectRoot, "/build/vauta"]];
  result.CARGO_ENCODED_RUSTFLAGS = mappings.filter(([source]) => source)
    .map(([source, destination]) => `--remap-path-prefix=${source}=${destination}`).join("\x1f");
  return result;
}

async function verifyAppPrivacy(directory, privatePaths) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await verifyAppPrivacy(file, privatePaths);
    else if (entry.isFile()) assertReleasePrivacy(await readFile(file), privatePaths);
    else throw new Error("The app contains an unexpected non-regular resource.");
  }
}

async function withMountedImage(image, mount, access, action) {
  await mkdir(mount, { recursive: true });
  execFileSync("/usr/bin/hdiutil", ["attach", access, "-noverify", "-noautoopen", "-nobrowse", "-quiet", "-mountpoint", mount, image]);
  try {
    return await action();
  } finally {
    // Spotlight can hold a new volume for a moment, so detaching may need a retry.
    for (let attempt = 1; ; attempt += 1) {
      const detached = spawnSync("/usr/bin/hdiutil", ["detach", "-quiet", mount]);
      if (detached.status === 0) break;
      if (attempt === 5) throw new Error("The disk image could not be unmounted.");
      await delay(1000);
    }
  }
}

// The Tauri bundler always reuses the app icon for the mounted disk and has no
// setting for another one. Rewrite the finished image with its own icon.
export async function replaceVolumeIcon(image, icon) {
  const bytes = await readFile(icon);
  const work = await mkdtemp(path.join(tmpdir(), "vauta-disk-image-"));
  const mount = path.join(work, "mount");
  const volumeIcon = path.join(mount, ".VolumeIcon.icns");
  const convert = (source, target, format) => execFileSync("/usr/bin/hdiutil",
    ["convert", source, "-quiet", "-format", ...format, "-o", target]);
  try {
    const writable = path.join(work, "writable.dmg");
    const finished = path.join(work, "finished.dmg");
    convert(image, writable, ["UDRW"]);
    await withMountedImage(writable, mount, "-readwrite", async () => {
      // Writing in place keeps the Finder attributes that the bundler set.
      await writeFile(volumeIcon, bytes, { flag: "r+" })
        .catch(() => { throw new Error("The disk image has no volume icon to replace."); });
      await truncate(volumeIcon, bytes.length);
      await rm(path.join(mount, ".fseventsd"), { recursive: true, force: true });
    });
    convert(writable, finished, ["UDZO", "-imagekey", "zlib-level=9"]);
    await withMountedImage(finished, mount, "-readonly", async () => {
      if (!bytes.equals(await readFile(volumeIcon))) throw new Error("The disk image icon was not replaced.");
      for (const name of (await readdir(mount)).filter(entry => entry.endsWith(".app"))) {
        execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", path.join(mount, name)]);
      }
    });
    await copyFile(finished, image);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function release() {
  if (process.platform !== "darwin") throw new Error("Build macOS releases on macOS.");
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const version = validateReleaseVersion(manifest.version,
    process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
  const notes = await readFile(path.join(root, "docs", "releases", `${version}.md`), "utf8");
  const output = path.join(root, "src-tauri", "target", "release-assets", version);
  await rm(output, { recursive: true, force: true });
  const env = releaseEnvironment(process.env);
  const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, env, stdio: "inherit", ...options });

  const tools = await mkdtemp(path.join(tmpdir(), "vauta-release-tools-"));
  try {
    await writeIconCompilerWrapper(tools);
    env.PATH = `${tools}${path.delimiter}${env.PATH}`;
    run("npm", ["run", "build", "--", "--verbose", "--target", "aarch64-apple-darwin", "--bundles", "app,dmg",
      "--config", "src-tauri/tauri.adhoc.conf.json", "--ci", "--", "--locked"]);
  } finally {
    await rm(tools, { recursive: true, force: true });
  }

  const bundle = path.join(root, "src-tauri", "target", "aarch64-apple-darwin", "release", "bundle");
  const app = path.join(bundle, "macos", "Vauta.app");
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  const signature = spawnSync("codesign", ["-dv", "--verbose=4", app],
    { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (signature.status !== 0 || !signature.stderr.includes("Signature=adhoc")
    || !signature.stderr.includes("TeamIdentifier=not set")) {
    throw new Error("Expected an ad hoc signature without a developer team identifier.");
  }
  const arch = run("lipo", ["-archs", path.join(app, "Contents", "MacOS", "vauta")], { stdio: "pipe" }).toString().trim();
  if (arch !== "arm64") throw new Error(`Expected an Apple Silicon binary, received ${arch}.`);
  const appVersion = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString",
    path.join(app, "Contents", "Info.plist")], { stdio: "pipe" }).toString().trim();
  if (appVersion !== version) throw new Error(`The app version ${appVersion} does not match ${version}.`);
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.html"]) {
    await readFile(path.join(app, "Contents", "Resources", name));
  }
  await verifyAppIcon(app);
  await verifyAppPrivacy(app, [root, homedir(), tmpdir(), env.CARGO_HOME, env.RUSTUP_HOME]);
  const binary = await readFile(path.join(app, "Contents", "MacOS", "vauta"));
  assertProductionCommands(binary);

  await mkdir(output, { recursive: true });
  const dmgName = `Vauta_${version}_aarch64.dmg`;
  const zipName = `Vauta_${version}_aarch64.app.zip`;
  const zipPath = path.join(output, zipName);
  await copyFile(path.join(bundle, "dmg", dmgName), path.join(output, dmgName));
  await replaceVolumeIcon(path.join(output, dmgName), path.join(root, "src-tauri", "icons", "disk-image.icns"));
  await rm(zipPath, { force: true });
  run("ditto", ["-c", "-k", "--norsrc", "--noextattr", "--noqtn", "--keepParent", app, zipPath]);
  const checksums = [];
  for (const name of [dmgName, zipName]) {
    checksums.push(`${createHash("sha256").update(await readFile(path.join(output, name))).digest("hex")}  ${name}`);
  }
  await writeFile(path.join(output, "SHA256SUMS.txt"), `${checksums.join("\n")}\n`);
  await writeFile(path.join(output, "RELEASE_NOTES.md"), publishedReleaseNotes(notes, version));
  console.log(`Release files: ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  release().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
