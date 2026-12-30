import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleasePrivacy } from "./publication-privacy.mjs";
import { assertProductionCommands, releaseEnvironment, validateReleaseVersion } from "./release-macos.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Ubuntu 22.04 has glibc 2.35. A build on a newer system can need a newer glibc,
// and the app would then not start on 22.04 or Debian 12.
export const newestGlibc = "2.35";

export function assertGlibcSupport(symbols) {
  const number = version => version.split(".").map(Number).reduce((total, part) => total * 1000 + part, 0);
  const versions = [...symbols.matchAll(/GLIBC_(\d+\.\d+)/g)].map(match => match[1]);
  if (!versions.length) throw new Error("The app's glibc requirement could not be read.");
  const newest = versions.reduce((a, b) => (number(b) > number(a) ? b : a));
  if (number(newest) > number(newestGlibc)) {
    throw new Error(`The app needs glibc ${newest}. Build on Ubuntu 22.04 so it needs ${newestGlibc} or older.`);
  }
  return newest;
}

async function verifyPackage(directory, privatePaths) {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory());
  for (const entry of files) {
    if (!entry.isFile()) throw new Error("The package contains an unexpected non-regular file.");
    assertReleasePrivacy(await readFile(path.join(entry.parentPath, entry.name)), privatePaths);
  }
  const app = path.join(directory, "usr", "bin", "vauta");
  assertProductionCommands(await readFile(app));
  console.log(`Needs glibc ${assertGlibcSupport(execFileSync("objdump", ["-T", app], { encoding: "utf8", maxBuffer: 1 << 26 }))} or newer`);
  const notices = await readFile(path.join(directory, "usr", "lib", "Vauta", "THIRD_PARTY_NOTICES.html"));
  if (!notices.equals(await readFile(path.join(root, "docs", "THIRD_PARTY_NOTICES_LINUX.html")))) {
    throw new Error("The package does not contain the Linux license notices.");
  }
  await readFile(path.join(directory, "usr", "lib", "Vauta", "LICENSE"));
}

async function release() {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Build Linux releases on x86-64 Linux.");
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const version = validateReleaseVersion(manifest.version,
    process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
  const output = path.join(root, "src-tauri", "target", "release-assets", `${version}-linux`);
  await rm(output, { recursive: true, force: true });
  const env = releaseEnvironment(process.env);
  const target = "x86_64-unknown-linux-gnu";
  const bundle = path.join(root, "src-tauri", "target", target, "release", "bundle");
  // A leftover package from an earlier version must not be mistaken for this one.
  await rm(bundle, { recursive: true, force: true });
  execFileSync("npm", ["run", "build", "--", "--target", target, "--bundles", "deb,rpm", "--ci", "--", "--locked"],
    { cwd: root, env, stdio: "inherit" });

  const deb = `Vauta_${version}_amd64.deb`;
  const rpm = `Vauta-${version}-1.x86_64.rpm`;
  const work = await mkdtemp(path.join(tmpdir(), "vauta-linux-packages-"));
  try {
    // "/tmp" is not checked, because X11 libraries name their socket directory there.
    const privatePaths = [root, homedir(), env.CARGO_HOME, env.RUSTUP_HOME];
    const contents = { deb: path.join(work, "deb"), rpm: path.join(work, "rpm") };
    await mkdir(contents.rpm);
    execFileSync("dpkg-deb", ["-R", path.join(bundle, "deb", deb), contents.deb]);
    execFileSync("sh", ["-c", 'rpm2cpio "$1" | cpio -idm --quiet', "sh", path.join(bundle, "rpm", rpm)], { cwd: contents.rpm });
    for (const directory of Object.values(contents)) await verifyPackage(directory, privatePaths);
  } finally {
    await rm(work, { recursive: true, force: true });
  }

  await mkdir(output, { recursive: true });
  await copyFile(path.join(bundle, "deb", deb), path.join(output, deb));
  await copyFile(path.join(bundle, "rpm", rpm), path.join(output, rpm));
  const checksums = [];
  for (const name of [deb, rpm]) {
    checksums.push(`${createHash("sha256").update(await readFile(path.join(output, name))).digest("hex")}  ${name}`);
  }
  // Separate from the macOS list, because the Linux files join a published release later.
  await writeFile(path.join(output, "SHA256SUMS-linux.txt"), `${checksums.join("\n")}\n`);
  console.log(`Release files: ${output}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  release().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
