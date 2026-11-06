import { readFileSync } from "node:fs";
import vm from "node:vm";
import { sourceSection } from "./source-section.js";

export const mainSource = readFileSync(new URL("../../main.js", import.meta.url), "utf8");

// Runs the named main.js regions in a fresh vm context. Each range is
// [start, end]; the slice includes start and stops before end. Variables the
// regions read must be properties of `context`. The regions must declare
// functions only, so state stays on the context where tests can change it.
export function runMainSlices(context, ...ranges) {
  vm.createContext(context);
  vm.runInContext(ranges.map(([start, end]) => sourceSection(mainSource, start, end)).join("\n"), context);
  return context;
}

// Copies vm-realm values into this realm so deepEqual ignores vm prototypes.
export const plain = value => JSON.parse(JSON.stringify(value));
