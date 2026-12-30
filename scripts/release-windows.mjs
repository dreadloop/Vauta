import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleasePrivacy } from "./publication-privacy.mjs";
import { assertProductionCommands, releaseEnvironment, validateReleaseVersion } from "./release-macos.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// A new Windows PC does not have the Visual C++ runtime, and hosted build machines
// do. An app that needs it opens there and then fails on the PC, so check the file.
export function assertNoSeparateRuntime(app) {
  const library = app.toString("latin1").match(/\b(?:vcruntime|msvcp)\d+(?:_\d+)?\.dll\b/i)?.[0];
  if (library) throw new Error(`The app needs ${library}, which Windows does not include.`);
}

export async function verifyInstallerContents(directory, privatePaths) {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory());
  for (const entry of files) {
    if (!entry.isFile()) throw new Error("The installer contains an unexpected non-regular file.");
    assertReleasePrivacy(await readFile(path.join(entry.parentPath, entry.name)), privatePaths);
  }
  const app = await readFile(path.join(directory, "vauta.exe"));
  assertProductionCommands(app);
  assertNoSeparateRuntime(app);
  const notices = await readFile(path.join(directory, "THIRD_PARTY_NOTICES.html"));
  if (!notices.equals(await readFile(path.join(root, "docs", "THIRD_PARTY_NOTICES_WINDOWS.html")))) {
    throw new Error("The installer does not contain the Windows license notices.");
  }
  await readFile(path.join(directory, "LICENSE"));
}

async function release() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build Windows releases on x86-64 Windows.");
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const version = validateReleaseVersion(manifest.version,
    process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
  const output = path.join(root, "src-tauri", "target", "release-assets", `${version}-windows`);
  await rm(output, { recursive: true, force: true });
  const env = releaseEnvironment(process.env);
  const target = "x86_64-pc-windows-msvc";
  const bundle = path.join(root, "src-tauri", "target", target, "release", "bundle");
  // A leftover installer from an earlier version must not be mistaken for this one.
  await rm(bundle, { recursive: true, force: true });
  // Node cannot start npm on Windows without a shell, so run the build script itself.
  execFileSync(process.execPath, [path.join(root, "scripts", "tauri-build.mjs"),
    "--target", target, "--bundles", "nsis", "--ci", "--", "--locked"], { cwd: root, env, stdio: "inherit" });

  const name = `Vauta_${version}_x64-setup.exe`;
  const installer = path.join(bundle, "nsis", name);
  const work = await mkdtemp(path.join(tmpdir(), "vauta-windows-installer-"));
  try {
    execFileSync("7z", ["x", "-y", `-o${work}`, installer], { stdio: ["ignore", "ignore", "inherit"] });
    await verifyInstallerContents(work, [root, homedir(), env.CARGO_HOME, env.RUSTUP_HOME]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  await mkdir(output, { recursive: true });
  await copyFile(installer, path.join(output, name));
  const checksum = createHash("sha256").update(await readFile(path.join(output, name))).digest("hex");
  // Separate from the macOS list, because the installer joins a published release later.
  await writeFile(path.join(output, "SHA256SUMS-windows.txt"), `${checksum}  ${name}\n`);
  console.log(`Release files: ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  release().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
