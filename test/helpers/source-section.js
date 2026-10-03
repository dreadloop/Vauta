import assert from "node:assert/strict";

// Exercise the shipped orchestration without initializing the whole webview.
// Missing or ambiguous boundaries must fail rather than execute an empty slice.
export function sourceSection(source, start, end) {
  const from = source.indexOf(start);
  assert(from >= 0, `Missing source boundary: ${start}`);
  assert.equal(source.indexOf(start, from + start.length), -1, `Ambiguous source boundary: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert(to > from, `Missing closing source boundary: ${end}`);
  return source.slice(from, to);
}
