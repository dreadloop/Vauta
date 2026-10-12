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
    const trials = [];
    const probe = (name, properties, resetAll = false) => {
      const input = document.createElement("input");
      input.value = "Text focus fixture";
      if (resetAll) input.style.setProperty("all", "initial", "important");
      for (const property of properties) input.style.setProperty(property, "initial", "important");
      cell.replaceChildren(input);
      input.focus();
      const focused = document.activeElement === input;
      const style = getComputedStyle(input);
      const computed = Object.fromEntries([...style].filter(property => !property.startsWith("--"))
        .map(property => [property, style.getPropertyValue(property)]));
      trials.push({ name, focused, properties });
      input.remove();
      previous?.focus();
      return { focused, computed };
    };
    try {
      const baseline = probe("baseline", []);
      const reset = probe("all", [], true);
      const differences = Object.keys(reset.computed)
        .filter(property => reset.computed[property] !== baseline.computed[property]);
      let remaining = differences;
      if (probe("individual-resets", remaining).focused) {
        let chunks = 2;
        while (remaining.length > 1 && trials.length < 60) {
          const size = Math.ceil(remaining.length / chunks);
          let reduced = false;
          for (let offset = 0; offset < remaining.length; offset += size) {
            const subset = remaining.filter((_, index) => index < offset || index >= offset + size);
            if (probe("reduce", subset).focused) {
              remaining = subset;
              chunks = Math.max(2, chunks - 1);
              reduced = true;
              break;
            }
          }
          if (!reduced) {
            if (chunks >= remaining.length) break;
            chunks = Math.min(remaining.length, chunks * 2);
          }
        }
      }
      return { immediate: baseline.focused, differences, remaining, trials };
    } finally {
      cell.replaceChildren(...children);
      previous?.focus();
    }
  `);
  assert.equal(cellResult.immediate, true,
    `The test webview must focus a new cell input: ${JSON.stringify(cellResult)}`);
}
