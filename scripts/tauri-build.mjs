import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeIconCompilerWrapper } from "./release-macos.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The Tauri CLI inherits Node's close-on-exec standard input, so its actool
// child starts with a closed stdin and cannot read an Icon Composer file
// (tauri-apps/tauri#15315, still open upstream). Reuse the release wrapper so
// local macOS bundles compile the Glass icon the same way. Other platforms
// never run actool and keep the inherited environment untouched.
export async function iconCompilerEnvironment(environment, { platform = process.platform } = {}) {
  if (platform !== "darwin") return { environment, cleanup: async () => {} };
  const tools = await mkdtemp(path.join(tmpdir(), "vauta-build-tools-"));
  await writeIconCompilerWrapper(tools);
  return {
    environment: { ...environment, PATH: `${tools}${path.delimiter}${environment.PATH ?? ""}` },
    cleanup: () => rm(tools, { recursive: true, force: true }),
  };
}

// tauri-build links the Visual C++ runtime into the app only when this is set, and
// newer Tauri CLIs no longer set it. Without it, Vauta does not start on a Windows PC
// that lacks Microsoft's separate runtime package.
export function runtimeEnvironment(environment, { platform = process.platform } = {}) {
  return platform === "win32" ? { ...environment, STATIC_VCRUNTIME: "true" } : environment;
}

async function build() {
  const { environment, cleanup } = await iconCompilerEnvironment(runtimeEnvironment(process.env));
  try {
    const cli = path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
    const result = spawnSync(process.execPath, [cli, "build", ...process.argv.slice(2)], {
      cwd: root, env: environment, stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    await cleanup();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
