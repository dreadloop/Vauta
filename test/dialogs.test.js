import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installDialogDismissal } from "../dialogs.js";

// Dialogs in page order. Each records how often it was dismissed.
function page(...options) {
  const keydown = [];
  const dialogs = options.map(({ open = true, backdrop } = {}) => {
    const dialog = { open, dismissed: 0, presses: [], addEventListener: (type, listener) => { assert.equal(type, "pointerdown"); dialog.presses.push(listener); } };
    dialog.press = target => dialog.presses.forEach(listener => listener({ target }));
    return Object.assign(dialog, { backdrop });
  });
  const document = {
    addEventListener: (type, listener) => { assert.equal(type, "keydown"); keydown.push(listener); },
    querySelectorAll: selector => { assert.equal(selector, ".modal:not(.hidden)"); return dialogs.filter(dialog => dialog.open); },
  };
  for (const modal of dialogs) {
    installDialogDismissal({ document, modal, dismiss: () => { modal.open = false; modal.dismissed += 1; }, backdrop: modal.backdrop });
  }
  const key = (name, defaultPrevented = false) => {
    const event = { key: name, defaultPrevented, preventDefault() { this.defaultPrevented = true; } };
    keydown.forEach(listener => listener(event));
    return event;
  };
  return { dialogs, key };
}

test("one Escape press dismisses only the topmost open dialog", () => {
  const { dialogs: [below, above, closed], key } = page({}, {}, { open: false });
  assert.equal(key("Escape").defaultPrevented, true);
  assert.deepEqual([below.dismissed, above.dismissed, closed.dismissed], [0, 1, 0]);
  key("Escape");
  assert.deepEqual([below.dismissed, above.dismissed, closed.dismissed], [1, 1, 0]);
  assert.equal(key("Escape").defaultPrevented, false, "with nothing open Escape is left to other handlers");
});

test("other keys and an Escape that something else handled leave the dialog open", () => {
  const { dialogs: [dialog], key } = page({});
  assert.equal(key("Enter").defaultPrevented, false);
  key("Escape", true);
  assert.equal(dialog.dismissed, 0);
});

test("a backdrop press dismisses the dialog unless that is turned off", () => {
  const { dialogs: [dialog, guarded] } = page({}, { backdrop: false });
  dialog.press({});
  assert.equal(dialog.dismissed, 0, "a press inside the dialog keeps it open");
  dialog.press(dialog);
  assert.equal(dialog.dismissed, 1);
  assert.equal(guarded.presses.length, 0);
});

test("every dialog but the save progress card has an Escape handler", () => {
  const read = name => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  const dialogs = [...read("index.html").matchAll(/<div id="([\w-]+)" class="modal hidden"/g)].map(match => match[1]);
  const source = ["main.js", "find-replace.js", "custom-layout.js"].map(read).join("\n");
  const installs = source.match(/installDialogDismissal\(\{ document, modal/g).length;
  // The cover preview has its own handler for Space and the arrows, and a running save cannot be dismissed.
  assert.equal(installs, dialogs.filter(id => !["progress-modal", "cover-preview-modal"].includes(id)).length);
});
