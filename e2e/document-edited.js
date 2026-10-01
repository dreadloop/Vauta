// Read the actual NSWindow property, rather than a frontend mirror.
export async function waitForDocumentEdited(browser, edited) {
  if (process.platform !== "darwin") return;
  await browser.waitUntil(async () => {
    const result = await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      window.__TAURI__.core.invoke("get_e2e_document_edited")
        .then(value => done(value), error => done(String(error)));
    `);
    if (typeof result !== "boolean") throw new Error(result);
    return result === edited;
  }, 5_000, `Expected the native unsaved-change indicator to be ${edited ? "set" : "cleared"}`);
}
