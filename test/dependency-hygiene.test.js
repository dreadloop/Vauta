import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("ID3 parser framing depends on an exactly pinned dependency", async () => {
  const cargo = await readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");
  assert.match(cargo, /^id3 = "=\d+\.\d+\.\d+"$/m);
});

test("package manifests declare the repository license", async () => {
  const [npmManifest, cargoManifest] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8").then(JSON.parse),
    readFile(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8"),
  ]);
  assert.equal(npmManifest.license, "MIT");
  assert.match(cargoManifest, /^license = "MIT"$/m);
});

test("dependency-resolving Cargo scripts preserve the checked-in lockfile", async () => {
  const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8").then(JSON.parse);
  for (const script of ["test:rust", "build:e2e", "lint:rust"]) {
    assert.match(manifest.scripts[script], /(?:^|\s)--locked(?:\s|$)/, `${script} must pass --locked`);
  }
  assert.doesNotMatch(manifest.scripts["format:rust"], /(?:^|\s)--locked(?:\s|$)/);
});
