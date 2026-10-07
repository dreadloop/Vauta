import assert from "node:assert/strict";
import test from "node:test";
import { createArtworkDropPreview } from "../artwork-drop.js";

function harness() {
  const cells = [0, 1].map(() => {
    const classes = new Set(["cell", "selected", "dirty"]);
    return { classes, classList: { add: name => classes.add(name), remove: name => classes.delete(name) } };
  });
  let hit = cells[0], blocked = false, conversions = 0;
  const callbacks = new Set();
  const preview = createArtworkDropPreview({
    schedule: callback => { callbacks.add(callback); return callback; },
    cancel: callback => callbacks.delete(callback),
    blocked: () => blocked,
    targetAtPoint: point => point && hit,
    resolvePosition: position => { conversions++; if (position?.unknown) throw new Error("Unknown zoom"); return position; },
  });
  return { preview, cells, callbacks,
    hit: value => { hit = value; }, block: value => { blocked = value; },
    conversions: () => conversions,
    flush() { for (const callback of [...callbacks]) { callbacks.delete(callback); callback(); } },
    highlighted: () => cells.filter(cell => cell.classes.has("artwork-drop-target")),
  };
}

test("native hover retains image classification when over events omit paths and coalesces work", () => {
  const h = harness();
  h.preview.nativeHover({ type: "enter", paths: ["/tmp/audio.mp3", "/tmp/ART.BMP"], position: {x: 1, y: 2} });
  for (let i = 0; i < 100; i++) h.preview.nativeHover({type: "over", position: {x: i, y: 2}});
  assert.equal(h.callbacks.size, 1);
  h.flush(); assert.deepEqual(h.highlighted(), [h.cells[0]]);
  h.hit(h.cells[1]); h.preview.nativeHover({type: "over", position: {x: 2, y: 2}}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[1]]);
  for (const cell of h.cells) assert.deepEqual([...cell.classes].filter(name => name !== "artwork-drop-target"), ["cell", "selected", "dirty"]);
  h.preview.end(); assert.deepEqual(h.highlighted(), []); assert.equal(h.callbacks.size, 0);
});

test("audio, unsupported files, and hover without entry never highlight", () => {
  const h = harness();
  for (const paths of [[], ["/tmp/a.mp3"], ["/tmp/a.gif"], ["/tmp/a.png.txt"]]) {
    h.preview.nativeHover({type: "enter", paths, position: {x: 1, y: 2}}); h.flush();
    assert.deepEqual(h.highlighted(), []);
    h.preview.end();
  }
  h.preview.nativeHover({type: "over", position: {x: 1, y: 2}}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("macOS protected hover uses the native hint and never converts DOM coordinates", () => {
  const h = harness();
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[0]]); assert.equal(h.conversions(), 0);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("macOS hint can arrive before DOM hover and stale sessions cannot redirect or clear it", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
  for (const phase of ["enter", "leave", "drop"]) h.preview.nativeHint({sessionId: 1, phase, hasImageFile: false});
  h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.end();
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 3, phase: "enter", hasImageFile: false}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("cancellation cancels pending painting and suppresses the same drag until exit", () => {
  const h = harness();
  h.preview.domHover({x: 1, y: 2});
  const stale = [...h.callbacks][0];
  h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); stale(); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
});

test("render refresh repairs stripped classes and re-hit-tests replacement mounted cells", () => {
  const h = harness();
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.png"], position: {x: 1, y: 2}}); h.flush();
  h.cells[0].classes.delete("artwork-drop-target"); h.preview.refresh();
  assert.deepEqual(h.highlighted(), [h.cells[0]]);
  h.hit(h.cells[1]); h.preview.refresh(); assert.deepEqual(h.highlighted(), [h.cells[1]]);
  h.hit(null); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
});

test("blocked editing and geometry invalidation clear the target until fresh hover", () => {
  const h = harness();
  const over = () => h.preview.nativeHover({type: "over", position: {x: 1, y: 2}});
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.webp"], position: {x: 1, y: 2}}); h.flush();
  h.block(true); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  h.block(false); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  over(); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.invalidatePosition(); assert.deepEqual(h.highlighted(), []);
  h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
  over(); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.nativeHover({type: "over", position: {unknown: true}}); h.flush();
  assert.deepEqual(h.highlighted(), []);
});

test("malformed metadata cannot enable or cancel a live preview", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  for (const hint of [null, {}, {sessionId: -1, phase: "enter", hasImageFile: true},
    {sessionId: 2, phase: "other", hasImageFile: true}, {sessionId: 2, phase: "enter", hasImageFile: "true"}]) h.preview.nativeHint(hint);
  h.flush(); assert.equal(h.highlighted().length, 1);
});

test("cancelling a known native session permits a fresh drag after its leave hint", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  h.preview.cancelDrag(); h.preview.domHover({x: 1, y: 2}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 1, phase: "leave", hasImageFile: false});
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
  h.preview.end(); h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 3, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); assert.equal(h.highlighted().length, 1);
});

test("a new native session discards a lost non-image session's coordinates", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: false});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.hit(h.cells[1]); h.preview.domHover({x: 3, y: 4}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[1]]);
});

test("a new native session recovers after a cancelled drag loses its leave hint", () => {
  const h = harness();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush(); h.preview.cancelDrag();
  h.preview.nativeHint({sessionId: 1, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 1, y: 2}); h.flush();
  assert.deepEqual(h.highlighted(), []);
  h.preview.nativeHint({sessionId: 2, phase: "enter", hasImageFile: true});
  h.preview.domHover({x: 3, y: 4}); h.flush();
  assert.deepEqual(h.highlighted(), [h.cells[0]]);
});

test("scroll refreshes coalesce with hover and blocked hover schedules no painting", () => {
  const h = harness();
  h.preview.nativeHover({type: "enter", paths: ["/tmp/a.png"], position: {x: 1, y: 2}});
  for (let i = 0; i < 100; i++) h.preview.scheduleRefresh();
  assert.equal(h.callbacks.size, 1);
  h.hit(h.cells[1]); h.flush(); assert.deepEqual(h.highlighted(), [h.cells[1]]);
  h.block(true);
  h.preview.domHover({x: 1, y: 2}); h.preview.scheduleRefresh();
  assert.equal(h.callbacks.size, 0); assert.deepEqual(h.highlighted(), []);
  h.block(false); h.preview.refresh(); assert.deepEqual(h.highlighted(), []);
});
