import { settle, startupOpenHarness } from "./helpers/startup-open.js";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("macOS packaging compiles the editable icon and retains an ICNS fallback", async () => {
  const root = path.join(projectRoot, "src-tauri");
  const config = JSON.parse(await readFile(path.join(root, "tauri.conf.json"), "utf8"));
  const document = config.bundle.icon.find(icon => icon.endsWith(".icon"));
  assert(document, "Icon Composer must be a bundle icon input, not only a copied resource");
  assert((await stat(path.join(root, document))).isDirectory());
  const annotations = JSON.parse(await readFile(path.join(root, document, "icon.json"), "utf8"));
  for (const group of annotations.groups) {
    for (const layer of group.layers) {
      const png = await readFile(path.join(root, document, "Assets", layer["image-name"]));
      assert.equal(png.readUInt32BE(16), 1024);
      assert.equal(png.readUInt32BE(20), 1024);
    }
  }
  const fallback = config.bundle.icon.find(icon => icon.endsWith(".icns"));
  assert.equal((await readFile(path.join(root, fallback))).toString("ascii", 0, 4), "icns");
  const plist = await readFile(path.join(root, "Info.plist"), "utf8");
  assert.doesNotMatch(plist, /<key>CFBundleIconName<\/key>/, "the bundler supplies the compiled asset name");
});

test("Windows and Linux select their own generated icon families", async () => {
  const root = path.join(projectRoot, "src-tauri");
  const windows = JSON.parse(await readFile(path.join(root, "tauri.windows.conf.json"), "utf8"));
  const ico = await readFile(path.join(root, windows.bundle.icon.find(icon => icon.endsWith(".ico"))));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = new Set();
  for (let index = 0; index < ico.readUInt16LE(4); index++) {
    const entry = 6 + index * 16;
    const width = ico[entry] || 256;
    assert.equal(ico[entry + 1] || 256, width);
    sizes.add(width);
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert(length > 0 && offset + length <= ico.length, "ICO representation must fit its container");
  }
  for (const size of [16, 24, 32, 48, 64, 256]) assert(sizes.has(size), `${size}px Windows icon is missing`);
  const linux = JSON.parse(await readFile(path.join(root, "tauri.linux.conf.json"), "utf8"));
  const linuxSizes = [];
  for (const icon of linux.bundle.icon) {
    assert(icon.startsWith("icons/linux/"), "Linux must select its freestanding tag assets");
    const png = await readFile(path.join(root, icon));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(16), png.readUInt32BE(20));
    linuxSizes.push(png.readUInt32BE(16));
  }
  assert.deepEqual(linuxSizes, [512, 256, 128, 64, 32], "the largest PNG must supply the window icon");
});

test("clipboard copying uses the cross-platform Tauri plugin", async () => {
  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  const artwork = await readFile(path.join(projectRoot, "src-tauri", "src", "artwork.rs"), "utf8");
  const cargo = await readFile(path.join(projectRoot, "src-tauri", "Cargo.toml"), "utf8");

  assert.match(cargo, /tauri-plugin-clipboard-manager = "2"/);
  assert.match(rust, /\.plugin\(tauri_plugin_clipboard_manager::init\(\)\)/);
  assert.match(artwork, /app\.clipboard\(\)[\s\S]+?\.write_image\(&image\)/);
  assert.doesNotMatch(rust, /Copying cover art is only supported on macOS/);
  assert.doesNotMatch(artwork, /Copying cover art is only supported on macOS/);
});

test("packaged Windows and Linux builds register MP3, M4A, and FLAC file opening", async () => {
  const linux = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "tauri.linux.conf.json"), "utf8"));
  assert.deepEqual(linux.bundle.fileAssociations.map(({ ext, mimeType }) => [ext, mimeType]),
    [[["mp3"], "audio/mpeg"], [["m4a"], "audio/mp4"], [["flac"], "audio/flac"]]);

  // Tauri's own Windows associations would replace the default app for these files.
  const windows = JSON.parse(await readFile(path.join(projectRoot, "src-tauri", "tauri.windows.conf.json"), "utf8"));
  assert.equal(windows.bundle.fileAssociations, undefined);
  const hooks = await readFile(path.join(projectRoot, "src-tauri", windows.bundle.windows.nsis.installerHooks), "utf8");
  for (const macro of ["VAUTA_OFFER_FOR", "VAUTA_WITHDRAW_FOR"]) {
    assert.deepEqual([...hooks.matchAll(new RegExp(`!insertmacro ${macro} "(\\w+)"`, "g"))].map(match => match[1]), ["mp3", "m4a", "flac"]);
  }
  assert.match(hooks, /WriteRegStr SHCTX "Software\\Classes\\\.\$\{TYPE\}\\OpenWithProgids" "Vauta\.Audio" ""/);

  const rust = await readFile(path.join(projectRoot, "src-tauri", "src", "lib.rs"), "utf8");
  // Both launch paths forward the rejected count of non-Unicode arguments, and the
  // first launch reads its arguments without the panicking UTF-8 requirement.
  assert.match(rust, /launch_open_paths\(&args, Path::new\(&cwd\)\);\s*forward_open_paths\(app, launch\.paths, launch\.rejected\)/);
  assert.match(rust, /std::env::args_os\(\)[\s\S]+?launch_open_paths\(&args, &cwd\);\s*forward_open_paths\(app\.handle\(\), launch\.paths, launch\.rejected\)/);
  assert.doesNotMatch(rust, /std::env::args\(\)/);
  const session = await readFile(path.join(projectRoot, "src-tauri", "src", "session.rs"), "utf8");
  assert.doesNotMatch(session, /std::env::args\(\)/);
});

test("the Linux launcher passes opened files to Vauta and lists it under audio apps", async () => {
  const root = path.join(projectRoot, "src-tauri");
  const linux = JSON.parse(await readFile(path.join(root, "tauri.linux.conf.json"), "utf8"));
  assert.equal(linux.bundle.category, "Music");
  for (const format of ["deb", "rpm"]) {
    assert.equal(linux.bundle.linux[format].desktopTemplate, "linux/vauta.desktop", `${format} must use Vauta's launcher`);
  }
  const launcher = await readFile(path.join(root, "linux", "vauta.desktop"), "utf8");
  // Without a file field code, "Open With" starts Vauta with no files.
  assert.match(launcher, /^Exec=\{\{exec\}\} %F$/m);
  assert.match(launcher, /^MimeType=\{\{mime_type\}\};$/m);
  assert.match(launcher, /^Categories=\{\{categories\}\}$/m);
});

// Import progress flushing without a visible animation frame is checked in
// import-performance.test.js.
test("startup installs path and import-progress listeners before draining launch paths", async () => {
  const frontend = await readFile(path.join(projectRoot, "main.js"), "utf8");
  // main.js hands startup-open.js the import-progress registration it must await.
  // The module's own ordering runs below, so only this wiring is a source check.
  assert.match(frontend, /const trackLoadProgressListenerReady = listenWithRetry\("track-load-progress"/);
  assert.match(frontend, /installStartupOpen\(\{[\s\S]+?trackLoadProgressReady: trackLoadProgressListenerReady,/);

  for (const pendingEvent of ["track-load-progress", "open-paths", "open-paths-rejected"]) {
    let register;
    const h = startupOpenHarness({
      flags: { blocked: false, renameInProgress: false },
      invoke: async command => (command === "take_pending_open_paths" ? ["/isolated/launch.mp3"] : undefined),
      listenReady: { [pendingEvent]: new Promise(resolve => { register = resolve; }) },
    });
    h.fire("recovery-required", { blocked: false, issues: [] });
    await settle();
    assert.deepEqual(h.commands(), [], `Launch paths must wait for the ${pendingEvent} listener`);
    register();
    await settle();
    assert.deepEqual(h.commands(), ["take_pending_open_paths"]);
    assert.deepEqual(h.imports, [["/isolated/launch.mp3"]]);
  }
});
