// Fails when a packaged script uses a name it never defines or imports.
// Many frontend tests run slices of main.js with names supplied by the test, so
// they still pass when main.js itself is missing an import.
//
// The frontend has no type annotations, so most of what TypeScript reports about
// it is noise. Only undefined names, broken imports, and syntax errors count.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tauriRoot = path.join(projectRoot, "src-tauri");

function packagedScripts() {
  const config = JSON.parse(readFileSync(path.join(tauriRoot, "tauri.conf.json"), "utf8"));
  return config.build.frontendDist
    .filter(asset => asset.endsWith(".js"))
    .map(asset => path.resolve(tauriRoot, asset));
}

const REPORTED = /Cannot find (?:name|module)|has no exported member|No value exists in scope|is not a module/;
const DIAGNOSTIC = /error TS(\d+): (.*)/;
// 2xxx, 7xxx, and 18xxx are type findings. Anything else means the code did not
// parse or TypeScript did not accept its options, so the scan proved nothing.
const TYPE_FINDING = /^(?:2\d{3}|7\d{3}|18\d{3})$/;

const files = process.argv.length > 2 ? process.argv.slice(2) : packagedScripts();
const result = spawnSync(process.execPath, [
  path.join(projectRoot, "node_modules", "typescript", "bin", "tsc"),
  "--ignoreConfig", "--noEmit", "--allowJs", "--checkJs", "--strict", "false", "--pretty", "false",
  "--target", "esnext", "--module", "esnext", "--moduleResolution", "bundler",
  "--lib", "esnext,dom,dom.iterable", "--types", "", ...files,
], { cwd: projectRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const lines = `${result.stdout ?? ""}`.split(/\r?\n/);
const diagnostics = lines.filter(line => DIAGNOSTIC.test(line));
const problems = diagnostics.filter(line => {
  const [, code, message] = line.match(DIAGNOSTIC);
  return !TYPE_FINDING.test(code) || REPORTED.test(message);
});

if (result.error || result.signal || (result.status !== 0 && diagnostics.length === 0)) {
  console.error("TypeScript could not run. Run npm ci, then try again.");
  console.error(result.error?.message ?? result.stderr);
  process.exitCode = 1;
} else if (problems.length) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
