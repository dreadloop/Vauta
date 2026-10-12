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
    const variants = [
      ["baseline", {}], ["all", { all: "initial" }],
      ["appearance", { appearance: "none", "-webkit-appearance": "none" }],
      ["box-sizing", { "box-sizing": "content-box" }],
      ["color-scheme", { "color-scheme": "normal" }],
      ["display", { display: "block" }],
      ["size-and-margins", { width: "auto", height: "auto", margin: "0", padding: "0" }],
      ["overflow-and-whitespace", { overflow: "visible", "white-space": "normal" }],
      ["baseline", {}],
    ];
    const trials = [];
    try {
      for (const [name, properties] of variants) {
        const input = document.createElement("input");
        input.value = "Text focus fixture";
        for (const [property, value] of Object.entries(properties)) input.style.setProperty(property, value, "important");
        cell.replaceChildren(input);
        input.focus();
        trials.push({ property: name, focused: document.activeElement === input });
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
