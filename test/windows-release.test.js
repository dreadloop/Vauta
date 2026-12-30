import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { assertNoSeparateRuntime, verifyInstallerContents } from "../scripts/release-windows.mjs";
import { runtimeEnvironment } from "../scripts/tauri-build.mjs";

const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8");

test("Windows builds include the Visual C++ runtime, and packaging rejects an app without it", () => {
  assert.equal(runtimeEnvironment({ PATH: "bin" }, { platform: "win32" }).STATIC_VCRUNTIME, "true");
  const other = { PATH: "bin" };
  assert.equal(runtimeEnvironment(other, { platform: "darwin" }), other);
  for (const library of ["VCRUNTIME140.dll", "vcruntime140_1.dll", "MSVCP140.dll"]) {
    assert.throws(() => assertNoSeparateRuntime(Buffer.from(`KERNEL32.dll\0${library}\0`)), new RegExp(`needs ${library}`, "i"));
  }
  // Windows 10 and 11 include these.
  assert.doesNotThrow(() => assertNoSeparateRuntime(Buffer.from("KERNEL32.dll\0api-ms-win-crt-runtime-l1-1-0.dll\0")));
});

test("Windows packaging checks the notices, private paths, and test commands in the installer", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "vauta-windows-contents-"));
  const write = (name, contents) => writeFile(path.join(directory, name), contents);
  try {
    await write("vauta.exe", "app");
    await write("LICENSE", "license");
    await write("THIRD_PARTY_NOTICES.html", await read("docs/THIRD_PARTY_NOTICES_WINDOWS.html"));
    await verifyInstallerContents(directory, []);
    await write("THIRD_PARTY_NOTICES.html", await read("docs/THIRD_PARTY_NOTICES.html"));
    await assert.rejects(verifyInstallerContents(directory, []), /Windows license notices/);
    await write("THIRD_PARTY_NOTICES.html", await read("docs/THIRD_PARTY_NOTICES_WINDOWS.html"));
    await write("vauta.exe", "D:\\a\\Vauta\\main.rs");
    await assert.rejects(verifyInstallerContents(directory, ["D:\\a\\Vauta"]), /private build path/);
    await write("vauta.exe", "set_e2e_save_delay");
    await assert.rejects(verifyInstallerContents(directory, []), /test-only commands/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the Windows installer carries the license notices for what it contains", async () => {
  const { bundle } = JSON.parse(await read("src-tauri/tauri.windows.conf.json"));
  // null removes the shared macOS notices when Tauri merges the two files.
  assert.deepEqual(bundle.resources, {
    "../docs/THIRD_PARTY_NOTICES.html": null,
    "../docs/THIRD_PARTY_NOTICES_WINDOWS.html": "THIRD_PARTY_NOTICES.html",
  });
  const notices = await read("docs/THIRD_PARTY_NOTICES_WINDOWS.html");
  const lock = await read("src-tauri/Cargo.lock");
  for (const name of ["webview2-com-sys", "clipboard-win"]) {
    const version = lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))[1];
    assert(notices.includes(`https://crates.io/crates/${name}/${version}"`), `${name} ${version} is missing; regenerate the Windows notices`);
  }
  // The WebView2 loader's version comes from this crate, so check the notice when it changes.
  assert.match(lock, /name = "webview2-com-sys"\nversion = "0\.38\.2"/);
  for (const part of ["Microsoft WebView2 SDK 1.0.3650.58", "NSIS 3.13", "nsis_tauri_utils 0.5.3"]) assert(notices.includes(part), part);
  assert(!notices.includes("crates/objc2/"), "macOS dependencies do not belong in the Windows notices");
  for (const other of ["docs/THIRD_PARTY_NOTICES.html", "docs/THIRD_PARTY_NOTICES_LINUX.html"]) {
    assert(!(await read(other)).includes("NSIS"), `${other} has no installer program to describe`);
  }
});

test("the hosted Windows job tests the installer on both processor types before a named release gets it", async () => {
  const workflow = await read(".github/workflows/windows-release.yml");
  assert.match(workflow, /release:\s+types: \[published\]/);
  assert.match(workflow, /runs-on: windows-2025/);
  assert.match(workflow, /arm:\s+needs: installer\s+runs-on: windows-11-arm/);
  assert.equal(workflow.match(/\.\/scripts\/test-windows-installer\.ps1/g).length, 2);
  assert.match(workflow, /upload:\s+if: github\.event_name == 'release' \|\| inputs\.release != ''\s+needs: \[installer, arm\]/);
  assert.equal(workflow.match(/contents: write/g).length, 1, "Only the upload job can write release contents");
  assert(workflow.indexOf("contents: write") > workflow.indexOf("  upload:"));
  // The upload job reads the files from the artifact's top folder, which a wildcard path would change.
  assert.match(workflow, /path: src-tauri\/target\/release-assets\/\$\{\{ env\.RELEASE_VERSION \}\}-windows\/\n/);
});
