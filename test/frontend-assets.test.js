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

test("every script and stylesheet linked by an HTML page is included in frontendDist", async () => {
  const config = JSON.parse(await readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  const frontendAssets = new Set(config.build.frontendDist.map(asset => path.resolve(tauriRoot, asset)));
  for (const page of ["index.html", "formatter.html"]) {
    const html = await readFile(path.join(projectRoot, page), "utf8");
    const linked = [...html.matchAll(/<(?:script|link)[^>]*\b(?:src|href)="\/([^"]+)"/g)].map(match => match[1]);
    assert(linked.length > 0, `${page} links no assets`);
    for (const asset of linked) {
      assert(frontendAssets.has(path.join(projectRoot, asset)), `${asset} from ${page} is not included in frontendDist`);
    }
  }
});

test("the standard quality gate syntax-checks every packaged JavaScript asset", async () => {
  const [config, manifest] = await Promise.all([
    readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8").then(JSON.parse),
    readFile(path.join(projectRoot, "package.json"), "utf8").then(JSON.parse),
  ]);
  const syntaxCommand = manifest.scripts["check:frontend:syntax"];
  assert.equal(typeof syntaxCommand, "string");
  for (const asset of config.build.frontendDist.filter(asset => asset.endsWith(".js"))) {
    assert.match(syntaxCommand, new RegExp(`(?:^| )node --check ${path.basename(asset)}(?: |$)`));
  }
  assert.match(manifest.scripts.check, /npm run check:frontend:syntax/);
});

test("temporary cover CSP includes the Windows asset origin without widening the file scope", async () => {
  const config = JSON.parse(await readFile(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  const imagePolicy = config.app.security.csp.split(";").find(policy => policy.trim().startsWith("img-src "));
  assert.match(imagePolicy, /(?:^|\s)http:\/\/asset\.localhost(?:\s|$)/);
  assert.deepEqual(config.app.security.assetProtocol.scope, ["$TEMP/vauta_covers/**"]);
});
