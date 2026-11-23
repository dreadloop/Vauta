import { customLayoutFields, customLayoutGroups, tagFieldDefinitions } from "./track-state.js";

// The Custom layout dialog. Each checkbox shows or hides one column and applies
// at once, so there is nothing to confirm or cancel. Settings offers it only
// while the Custom layout is active.
export function installCustomLayoutDialog({ document, modal, groups, openButton, doneButton, currentFields, applyFields, showModal, hideModal }) {
  const checkboxes = new Map();
  groups.replaceChildren(...customLayoutGroups.map(group => {
    const fieldset = document.createElement("fieldset");
    fieldset.className = "custom-layout-group";
    const legend = document.createElement("legend");
    legend.textContent = group;
    fieldset.append(legend);
    for (const field of customLayoutFields.filter(field => tagFieldDefinitions[field].group === group)) {
      const label = document.createElement("label");
      label.className = "custom-layout-option";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = field;
      checkboxes.set(field, checkbox);
      label.append(checkbox, document.createTextNode(tagFieldDefinitions[field].label));
      fieldset.append(label);
    }
    return fieldset;
  }));

  function sync() {
    const shown = new Set(currentFields());
    for (const [field, checkbox] of checkboxes) checkbox.checked = shown.has(field);
  }
  function open() {
    sync();
    showModal(modal);
  }
  function close() {
    if (!modal.classList.contains("hidden")) hideModal(modal);
  }

  groups.addEventListener("change", event => {
    if (!checkboxes.has(event.target.value)) return;
    applyFields(customLayoutFields.filter(field => checkboxes.get(field).checked));
  });
  openButton.addEventListener("click", open);
  doneButton.addEventListener("click", close);
  modal.addEventListener("pointerdown", event => {
    if (event.target === modal) close();
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented || modal.classList.contains("hidden")) return;
    event.preventDefault();
    close();
  });
  return { open, close, sync };
}
