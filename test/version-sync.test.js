import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("release version stays synchronized across package and Tauri manifests", async () => {
  const [packageManifest, tauriConfig, cargoManifest, packageLock, cargoLock] = await Promise.all([
    readFile(path.join(projectRoot, "package.json"), "utf8").then(JSON.parse),
    readFile(path.join(projectRoot, "src-tauri", "tauri.conf.json"), "utf8").then(JSON.parse),
    readFile(path.join(projectRoot, "src-tauri", "Cargo.toml"), "utf8"),
    readFile(path.join(projectRoot, "package-lock.json"), "utf8").then(JSON.parse),
    readFile(path.join(projectRoot, "src-tauri", "Cargo.lock"), "utf8"),
  ]);
  const cargoVersion = cargoManifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert(cargoVersion, "src-tauri/Cargo.toml must declare a package version");
  assert.equal(tauriConfig.version, packageManifest.version);
  assert.equal(cargoVersion, packageManifest.version);
  assert.equal(packageLock.version, packageManifest.version);
  assert.equal(packageLock.packages[""].version, packageManifest.version);
  assert.equal(cargoLock.match(/\[\[package\]\]\nname = "vauta"\nversion = "([^"]+)"/)?.[1], packageManifest.version);
});
