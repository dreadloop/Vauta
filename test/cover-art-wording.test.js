import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { shortcutSheetGroups } from "../shortcuts.js";

test("the interface calls a track's picture cover art, and what you paste an image", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const visible = [
    ...[...html.matchAll(/>([^<]+)</g)].map(match => match[1]),
    ...[...html.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map(match => match[1]),
  ];
  assert.deepEqual(visible.filter(text => /artwork/i.test(text)), []);

  const labels = shortcutSheetGroups("MacIntel").find(group => group.title === "Cover art").items.map(item => item.label);
  assert.ok(labels.includes("Paste a new image"), labels.join(", "));
});
