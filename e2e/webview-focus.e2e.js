import assert from "node:assert/strict";

export async function runWebviewFocus(browser) {
  await browser.waitForText("#track-count", "1 track");
  const result = await browser.executeSync(`
    const previous = document.activeElement;
    const input = document.createElement("input");
    input.type = "text";
    document.body.append(input);
    try {
      input.focus();
      const immediate = document.activeElement === input;
      const rect = input.getBoundingClientRect();
      input.focus();
      return { immediate, afterLayout: document.activeElement === input,
        width: rect.width, height: rect.height, documentFocused: document.hasFocus() };
    } finally {
      input.remove();
      previous?.focus();
    }
  `);
  assert.equal(result.immediate, true,
    `The test webview must focus a new text input: ${JSON.stringify(result)}`);
  await browser.click('td.cell[data-key="title"]');
  const cellResult = await browser.executeSync(`
    const cell = document.querySelector('td.cell[data-key="title"]');
    const previous = document.activeElement;
    const children = [...cell.childNodes];
    const properties = [null, "all", "width", "height", "margin", "padding",
      "overflow-x", "border", "outline", "outline-offset", "background", "color",
      "font", "text-overflow", "white-space", "user-select", "-webkit-user-select", null];
    const trials = [];
    try {
      for (const property of properties) {
        const input = document.createElement("input");
        input.value = "Text focus fixture";
        if (property) input.style.setProperty(property, "initial", "important");
        cell.replaceChildren(input);
        input.focus();
        trials.push({ property: property || "baseline", focused: document.activeElement === input });
        input.remove();
        previous?.focus();
      }
      return { immediate: trials[0].focused, trials };
    } finally {
      cell.replaceChildren(...children);
      previous?.focus();
    }
  `);
  assert.equal(cellResult.immediate, true,
    `The test webview must focus a new cell input: ${JSON.stringify(cellResult)}`);
}
