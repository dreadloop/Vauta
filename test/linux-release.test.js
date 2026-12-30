import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assertGlibcSupport, newestGlibc } from "../scripts/release-linux.mjs";

const read = name => readFile(new URL(`../${name}`, import.meta.url), "utf8");

test("Linux packaging rejects an app that needs a newer glibc than Ubuntu 22.04 has", () => {
  assert.equal(newestGlibc, "2.35");
  // 2.4 is older than 2.34, so versions compare by number and not as text.
  assert.equal(assertGlibcSupport("(GLIBC_2.4) fputs\n(GLIBC_2.34) main\n(GLIBC_2.2.5) puts"), "2.34");
  assert.throws(() => assertGlibcSupport("(GLIBC_2.2.5) puts\n(GLIBC_2.39) main"), /needs glibc 2\.39.*Ubuntu 22\.04/);
  assert.throws(() => assertGlibcSupport("no versions"), /could not be read/);
});

test("Linux packages carry the license notices for Linux dependencies", async () => {
  const { bundle } = JSON.parse(await read("src-tauri/tauri.linux.conf.json"));
  const shared = JSON.parse(await read("src-tauri/tauri.conf.json")).bundle.resources;
  // null removes the shared macOS notices when Tauri merges the two files.
  assert.equal(shared["../docs/THIRD_PARTY_NOTICES.html"], "THIRD_PARTY_NOTICES.html");
  assert.deepEqual(bundle.resources, {
    "../docs/THIRD_PARTY_NOTICES.html": null,
    "../docs/THIRD_PARTY_NOTICES_LINUX.html": "THIRD_PARTY_NOTICES.html",
  });
  const notices = await read("docs/THIRD_PARTY_NOTICES_LINUX.html");
  const lock = await read("src-tauri/Cargo.lock");
  for (const name of ["webkit2gtk", "gtk", "zbus"]) {
    const version = lock.match(new RegExp(`name = "${name}"\\nversion = "([^"]+)"`))[1];
    assert(notices.includes(`https://crates.io/crates/${name}/${version}"`), `${name} ${version} is missing; regenerate the Linux notices`);
  }
  assert(!notices.includes("crates/objc2/"), "macOS dependencies do not belong in the Linux notices");
});

test("the hosted Linux job builds on Ubuntu 22.04 and uploads only to a named release", async () => {
  const workflow = await read(".github/workflows/linux-release.yml");
  assert.match(workflow, /container: ubuntu:22\.04/);
  assert.match(workflow, /release:\s+types: \[published\]/);
  assert.match(workflow, /upload:\s+if: github\.event_name == 'release' \|\| inputs\.release != ''\s+needs: packages/);
  assert.equal(workflow.match(/contents: write/g).length, 1, "Only the upload job can write release contents");
  assert(workflow.indexOf("contents: write") > workflow.indexOf("  upload:"));
  // The upload job reads the files from the artifact's top folder, which a wildcard path would change.
  assert.match(workflow, /path: src-tauri\/target\/release-assets\/\$\{\{ env\.RELEASE_VERSION \}\}-linux\/\n/);
});
