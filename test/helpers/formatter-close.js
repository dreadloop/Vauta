import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { sourceSection } from "./source-section.js";

const source = await readFile(new URL("../../formatter.js", import.meta.url), "utf8");

// Runs the shipped formatter close route (requestFormatterClose and the native
// close-requested handler) against fakes. The full formatter harness does not
// expose the native window handlers.
export function formatterCloseHarness({ applying = false, invoke = async () => {} } = {}) {
  const events = [];
  let closeHandler;
  const state = { applying, closed: false, epoch: 0 };
  const context = vm.createContext({
    state, previewTimer: 7, events,
    setStatus: text => events.push(["status", text]),
    statusError: (fallback, error) => events.push(["statusError", fallback, String(error)]),
    clearTimeout: id => events.push(["clearTimeout", id]),
    invoke: async command => { events.push(["invoke", command]); return invoke(command); },
    appWindow: { onCloseRequested(handler) { closeHandler = handler; } },
  });
  vm.runInContext(sourceSection(source, "async function requestFormatterClose()", "function trapFocus("), context);
  return {
    state, events,
    // Mirrors the native close button, the OS close command, and Cmd/Ctrl+W: all arrive here.
    async nativeClose() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      closeHandler(event);
      await new Promise(resolve => setImmediate(resolve));
      return event;
    },
  };
}
