import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the notice template renders dependency licenses verbatim and retains embedded icon licenses", async () => {
  const [template, notices] = await Promise.all([
    readFile(new URL("../scripts/licenses.hbs", import.meta.url), "utf8"),
    readFile(new URL("../docs/THIRD_PARTY_NOTICES.html", import.meta.url), "utf8"),
  ]);
  assert.match(template, /\{\{#each licenses\}\}[\s\S]*<pre>\{\{text\}\}<\/pre>/);
  const embeddedLicense = [...template.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].at(-1)[1];
  const publishedIconLicense = [...notices.matchAll(/<pre>([\s\S]*?)<\/pre>/g)].at(-1)[1];
  assert.equal(embeddedLicense, publishedIconLicense);
  for (const source of [template, notices]) assert(source.includes("The app does not load the Lucide JavaScript library."));
  assert.match(embeddedLicense, /ISC License[\s\S]*The MIT License \(MIT\)/);
  assert.match(template, /Action icons use <a href="https:\/\/www\.npmjs\.com\/package\/lucide\/v\/1\.8\.0">Lucide 1\.8\.0<\/a>\./);
});
