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
}
