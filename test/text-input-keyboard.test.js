import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isImeKey } from "../track-state.js";

const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");

test("IME composition keys are distinguished from committed text input", () => {
  assert.equal(isImeKey({ isComposing: true }), true);
  assert.equal(isImeKey({ isComposing: false, keyCode: 229 }), true);
  assert.equal(isImeKey({ isComposing: false, keyCode: 13 }), false);
  assert.ok(!isImeKey({}));
});

test("IME composition keys do not trigger inline edit, Find, Replace, or grid actions", () => {
  assert.match(source, /input\.addEventListener\("keydown", e => \{\s*if \(isImeKey\(e\)\) return;/);
  assert.match(source, /findQuery\.addEventListener\("keydown", event => \{\s*if \(isImeKey\(event\)\) return;/);
  assert.match(source, /replaceQuery\.addEventListener\("keydown", event => \{\s*if \(isImeKey\(event\)\) return;/);
  assert.match(source, /\$\("#grid-wrap"\)\.addEventListener\("keydown", e => \{\s*if \(isImeKey\(e\)\) return;/);
});

test("type-to-edit accepts AltGr characters while plain Ctrl shortcuts stay ignored", () => {
  assert.match(source, /else if \(e\.key\.length === 1 && key !== "coverPath" && !e\.metaKey && \(!e\.ctrlKey \|\| e\.altKey\)\) \{/);
});
