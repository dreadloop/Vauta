import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tauriRoot = path.join(projectRoot, "src-tauri");

test("every local frontend module is included in Tauri's asset allowlist", async () => {
  const config = JSON.parse(await readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  const frontendAssets = new Set(config.build.frontendDist.map(asset => path.resolve(tauriRoot, asset)));
  const pending = [path.join(projectRoot, "main.js"), path.join(projectRoot, "formatter.js")];
  const visited = new Set();

  while (pending.length) {
    const modulePath = pending.pop();
    if (visited.has(modulePath)) continue;
    visited.add(modulePath);
    assert(frontendAssets.has(modulePath), `${path.relative(projectRoot, modulePath)} is not included in frontendDist`);

    const source = await readFile(modulePath, "utf8");
    for (const match of source.matchAll(/\b(?:import|export)\s+(?:[^"']+?\s+from\s+)?["'](\.[^"']+)["']/g)) {
      pending.push(path.resolve(path.dirname(modulePath), match[1]));
    }
  }
});
