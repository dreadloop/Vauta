import assert from "node:assert/strict";
import test from "node:test";
import { sourceSection } from "./helpers/source-section.js";

test("source extraction rejects missing, reversed, and ambiguous boundaries", () => {
  assert.equal(sourceSection("start body end", "start", "end"), "start body ");
  for (const source of ["body end", "start body", "end start body", "start start end"]) {
    assert.throws(() => sourceSection(source, "start", "end"));
  }
});
