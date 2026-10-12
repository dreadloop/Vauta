import assert from "node:assert/strict";

export async function runWebviewFocus(browser) {
  await browser.waitForText("#track-count", "1 track");
  await browser.click('td.cell[data-key="title"]');
  const result = await browser.executeSync(`
    const cell = document.querySelector('td.cell[data-key="title"]');
    const previous = document.activeElement;
    const children = [...cell.childNodes];
    const input = document.createElement("input");
    input.value = "Text focus fixture";
    cell.replaceChildren(input);
    try {
      input.focus();
      return { focused: document.activeElement === input,
        startupMode: document.documentElement.dataset.startupMode,
        visibility: getComputedStyle(input).visibility,
        startupGateMatches: document.documentElement.matches(':not([data-startup-mode="editor"]):not([data-startup-mode="recovery"])'),
        ancestors: [input, cell, cell.parentElement, cell.parentElement.parentElement,
          document.querySelector("#track-grid"), document.querySelector("#grid-wrap"), document.body,
          document.documentElement].map(element => ({tag: element.tagName, id: element.id,
            visibility: getComputedStyle(element).visibility, display: getComputedStyle(element).display})) };
    } finally {
      cell.replaceChildren(...children);
      previous?.focus();
    }
  `);
  assert.equal(result.visibility, "visible", `The cell editor must inherit visible startup state: ${JSON.stringify(result)}`);
  assert.equal(result.focused, true,
    `The test webview must focus a new cell input: ${JSON.stringify(result)}`);
}
