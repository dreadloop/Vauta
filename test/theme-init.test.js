import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the saved theme is applied before the stylesheet can paint", async () => {
  const html = await readFile(path.join(projectRoot, "index.html"), "utf8");
  const initializer = await readFile(path.join(projectRoot, "theme-init.js"), "utf8");

  assert(html.indexOf('src="/theme-init.js"') < html.indexOf('href="/styles.css"'));
  assert.match(initializer, /localStorage\.getItem\("vauta-theme"\)/);
  assert.match(initializer, /localStorage\.getItem\("vauta-dark-mode"\)/);
  assert.match(initializer, /matchMedia\("\(prefers-color-scheme: dark\)"\)/);
  assert.match(initializer, /document\.documentElement\.classList\.toggle\("dark", darkModeEnabled\)/);
});
