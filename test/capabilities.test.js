import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tauriRoot = path.join(projectRoot, "src-tauri");

// Every core permission the production webviews need. Keep this list explicit so
// a broader grant or a new permission fails the test until it is added here.
const productionPermissions = [
  "core:event:allow-listen",
  "core:event:allow-unlisten",
  "core:window:allow-is-fullscreen",
  "core:window:allow-internal-toggle-maximize",
  "core:window:allow-start-dragging",
];

// The desktop suite drives the app through the webview, so its capability adds
// only the event emission and window reads the harness scripts call. Production
// builds never load it.
const e2ePermissions = [
  "core:event:allow-emit",
  "core:event:allow-emit-to",
  "core:window:allow-inner-size",
  "core:window:allow-is-maximized",
  "core:window:allow-scale-factor",
];

test("the production capability grants only the narrow core allowlist", async () => {
  const capability = JSON.parse(await readFile(path.join(tauriRoot, "capabilities", "default.json"), "utf8"));

  assert.equal(capability.identifier, "default");
  assert.deepEqual(capability.windows, ["main", "filename-formatter"]);
  assert.deepEqual([...capability.permissions].sort(), [...productionPermissions].sort());

  for (const permission of capability.permissions) {
    assert.match(permission, /^core:(?:event|window):allow-[a-z-]+$/, `${permission} is not a narrow core permission`);
    assert(!permission.includes("core:default"), "core:default must not be granted");
    assert(!permission.includes(":menu:"), "the menu API must not be granted");
    assert(!permission.includes(":tray:"), "the tray API must not be granted");
    assert(!permission.includes("emit"), "the production capability must not grant event emission");
  }
});

test("the e2e capability adds only test harness emissions and window reads", async () => {
  const capability = JSON.parse(await readFile(path.join(tauriRoot, "capabilities-e2e", "e2e.json"), "utf8"));

  assert.equal(capability.identifier, "e2e");
  assert.deepEqual(capability.windows, ["main", "filename-formatter"]);
  assert.deepEqual([...capability.permissions].sort(), [...e2ePermissions].sort());
  for (const permission of capability.permissions) {
    assert(
      !productionPermissions.includes(permission),
      `${permission} belongs in the production capability, not the e2e capability`,
    );
  }
});

test("build.rs loads the e2e capability only when the e2e feature is enabled", async () => {
  const buildScript = await readFile(path.join(tauriRoot, "build.rs"), "utf8");

  assert.match(buildScript, /CARGO_FEATURE_E2E/);
  assert.match(buildScript, /"\.\/capabilities\*\/\*\*\/\*"/, "the e2e pattern must include the production capabilities directory");
  assert.match(buildScript, /"\.\/capabilities\/\*\*\/\*"/, "the production pattern must include only the production capabilities directory");
  assert.match(buildScript, /cargo:rerun-if-changed=capabilities/);
  assert.match(buildScript, /cargo:rerun-if-changed=capabilities-e2e/);
});

test("the Tauri config does not inline a broader capability set", async () => {
  const config = JSON.parse(await readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  assert.equal(config.app.security.capabilities, undefined);
});
