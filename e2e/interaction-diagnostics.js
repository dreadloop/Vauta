// These functions execute inside the isolated test webview. Keep them self-contained.
export function installInteractionDiagnostics() {
  const events = [];
  window.__vautaE2eInteractionEvents = events;
  for (const type of ["click", "focusin", "focusout", "keydown", "keyup", "input", "change"]) {
    document.addEventListener(type, event => {
      const target = event.target;
      const cell = target?.closest?.("td.cell");
      events.push({
        type, target: target?.tagName ?? null, id: target?.id ?? null,
        focused: document.hasFocus(),
        cell: cell?.dataset.key ?? null, row: cell?.dataset.row ?? null,
        key: typeof event.key === "string" ? event.key.slice(0, 24) : null,
        valueLength: typeof target?.value === "string" ? target.value.length : null,
      });
      if (events.length > 64) events.shift();
    }, true);
  }
}

export function collectInteractionDiagnostics() {
  const describe = element => element ? {
    tag: element.tagName, id: element.id,
    cell: element.closest?.("td.cell")?.dataset.key ?? null,
    connected: element.isConnected,
  } : null;
  const input = document.querySelector("td.cell input");
  const inputStyle = input ? getComputedStyle(input) : null;
  const inputRect = input?.getBoundingClientRect();
  const selected = [...document.querySelectorAll("td.cell.selected")];
  return {
    focused: document.hasFocus(), visibility: document.visibilityState,
    activeElement: describe(document.activeElement),
    editor: input ? {
      ...describe(input), value: input.value.slice(0, 160), valueLength: input.value.length,
      invalid: input.getAttribute("aria-invalid"),
      type: input.type, disabled: input.disabled, readOnly: input.readOnly,
      inertAncestor: Boolean(input.closest("[inert]")),
      display: inputStyle.display, visibility: inputStyle.visibility,
      rect: { x: inputRect.x, y: inputRect.y, width: inputRect.width, height: inputRect.height },
      rectCount: input.getClientRects().length,
    } : null,
    selectedCount: selected.length,
    selectedCells: selected.slice(0, 8).map(cell => ({
      key: cell.dataset.key, row: cell.dataset.row,
      value: (cell.dataset.value ?? cell.textContent).slice(0, 160),
    })),
    trackCount: document.querySelector("#track-count")?.textContent ?? null,
    status: document.querySelector("#status")?.textContent?.slice(0, 300) ?? null,
    events: window.__vautaE2eInteractionEvents ?? [],
  };
}
