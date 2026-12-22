import assert from "node:assert/strict";
import test from "node:test";
import { installCustomLayoutDialog } from "../custom-layout.js";
import * as state from "../track-state.js";

function element(tag) {
  const listeners = new Map();
  const classes = new Set();
  return {
    tag, children: [], textContent: "", checked: false, value: "",
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(name, handler) { listeners.set(name, [...(listeners.get(name) || []), handler]); },
    emit(name, event = {}) { (listeners.get(name) || []).forEach(handler => handler(event)); },
  };
}

function checkboxesIn(groupsElement) {
  return new Map(groupsElement.children.flatMap(fieldset => fieldset.children
    .filter(child => child.tag === "label")
    .map(label => [label.children[0].value, label.children[0]])));
}

test("the Custom layout dialog lists every optional field once, grouped in grid order", () => {
  const groups = element("div");
  installCustomLayoutDialog({
    document: { createElement: element, createTextNode: text => ({ text }), addEventListener() {} },
    modal: element("div"), groups, openButton: element("button"), doneButton: element("button"),
    currentFields: () => [], applyFields() {}, showModal() {}, hideModal() {},
  });
  assert.deepEqual(groups.children.map(fieldset => fieldset.children[0].textContent), state.customLayoutGroups);
  const listed = groups.children.flatMap(fieldset => fieldset.children.slice(1).map(label => label.children[0].value));
  assert.deepEqual([...listed].sort(), [...state.customLayoutFields].sort());
  for (const fieldset of groups.children) {
    const fields = fieldset.children.slice(1).map(label => label.children[0].value);
    assert.deepEqual(fields, state.customLayoutFields.filter(field => fields.includes(field)), "grid order within a group");
    assert(fieldset.children.slice(1).every(label => label.children[0].type === "checkbox"));
  }
});

test("opening the dialog ticks the current columns, and each change applies at once", () => {
  const groups = element("div");
  const openButton = element("button");
  const doneButton = element("button");
  const modal = element("div");
  modal.classList.add("hidden");
  const applied = [];
  let shown = 0;
  let current = state.fieldsForTagLayout("spotify");
  const keydown = [];
  installCustomLayoutDialog({
    document: { createElement: element, createTextNode: text => ({ text }), addEventListener: (name, handler) => keydown.push(handler),
      querySelectorAll: () => (modal.classList.contains("hidden") ? [] : [modal]) },
    modal, groups, openButton, doneButton,
    currentFields: () => current,
    applyFields(next) { applied.push(next); current = state.fieldsForTagLayout("custom", next); },
    showModal(target) { shown += 1; target.classList.remove("hidden"); },
    hideModal(target) { target.classList.add("hidden"); },
  });
  const boxes = checkboxesIn(groups);
  openButton.emit("click");
  assert.equal(shown, 1);
  assert.deepEqual([...boxes].filter(([, box]) => box.checked).map(([field]) => field), ["artist", "album"]);

  boxes.get("year").checked = true;
  groups.emit("change", { target: boxes.get("year") });
  assert.deepEqual(applied, [["artist", "album", "year"]]);
  boxes.get("artist").checked = false;
  groups.emit("change", { target: boxes.get("artist") });
  assert.deepEqual(applied.at(-1), ["album", "year"]);

  const event = { key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  keydown.forEach(handler => handler(event));
  assert.equal(event.defaultPrevented, true);
  assert.equal(modal.classList.contains("hidden"), true);
  // Escape while the dialog is closed is left for other handlers.
  const ignored = { key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  keydown.forEach(handler => handler(ignored));
  assert.equal(ignored.defaultPrevented, false);

  openButton.emit("click");
  doneButton.emit("click");
  assert.equal(modal.classList.contains("hidden"), true);
  openButton.emit("click");
  modal.emit("pointerdown", { target: modal });
  assert.equal(modal.classList.contains("hidden"), true, "clicking the backdrop closes it");
});
