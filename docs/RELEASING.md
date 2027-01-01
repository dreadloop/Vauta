# Preparing a Vauta release

## Current distribution

Vauta 1.4.6 targets Apple Silicon Macs. It is ad hoc signed, not Apple
Developer ID signed or notarized. Linux packages cover x86-64 systems with glibc
2.34 and WebKitGTK 4.1 or newer. An unsigned installer covers 64-bit Windows 10 and 11.
Intel Macs and older macOS versions
still need release verification. The application identifier remains
`com.vauta`, preserving its existing application-data and recovery location.

## Prepare the version and notes

Update the version in `package.json`, `src-tauri/Cargo.toml`, and
`src-tauri/tauri.conf.json`. Synchronize the root entries in `package-lock.json`
and `src-tauri/Cargo.lock`. Add `docs/releases/<version>.md` with the changes,
download instructions, and relevant limits, and move the `Unreleased` entries in
`CHANGELOG.md` into a section named for the version. The release tag must be
`v<version>`.

## Generate dependency notices

Install the notice generator outside the app's dependency graph:

```sh
cargo install --locked --version 0.9.2 --features cli cargo-about
cargo about generate --locked --manifest-path src-tauri/Cargo.toml --config about.toml --target aarch64-apple-darwin --fail --output-file docs/THIRD_PARTY_NOTICES.html scripts/licenses.hbs
cargo about generate --locked --manifest-path src-tauri/Cargo.toml --config about.toml --target x86_64-unknown-linux-gnu --fail --output-file docs/THIRD_PARTY_NOTICES_LINUX.html scripts/licenses.hbs
cargo about generate --locked --manifest-path src-tauri/Cargo.toml --config about.toml --target x86_64-pc-windows-msvc --fail --output-file docs/THIRD_PARTY_NOTICES_WINDOWS.html scripts/licenses.hbs
```

Regenerate all three checked-in notices whenever the Rust lockfile or notice template changes. Normalize
line endings to LF and remove trailing whitespace without changing license text. The selected
licenses cover each platform's normal dependencies; build tools, test tools, and
other platforms' dependencies are excluded. Review generator warnings and retain upstream
copyright notices. Dependency links in the output point to their published source.
The Windows notices also cover Microsoft's WebView2 loader and the NSIS installer program,
which are not Rust packages. `scripts/licenses.hbs` holds their text and versions: update them
when `webview2-com-sys` or the Tauri CLI changes the version it uses.
The Tauri bundle includes the generated third-party notices and Vauta's MIT license under
`Vauta.app/Contents/Resources`.

The maintainer generated the app artwork. [Project assets](ASSETS.md) records
its provenance and the synthetic test fixtures. Review new assets before adding
them; dependency license generation does not cover project artwork.

## Verify and build locally

```sh
npm ci
npm run check
npm run test:e2e:full
rustup target add aarch64-apple-darwin
npm run release:macos
```

Desktop tests use isolated synthetic fixtures and require a macOS desktop session.
They change focus and the clipboard. Avoid interacting with the mouse or keyboard
while those journeys run.

Before tagging, compare the README images with the release build and recapture any
that no longer match. [Capture notes](images/CAPTURE.md) describe each image.

The release command performs a locked production build with the explicit ad hoc
overlay. It clears inherited Apple credentials and alternate Tauri configuration,
then checks the ad hoc signing identity, Apple Silicon architecture, version, and
bundled notices. Compiler path mappings remove local home, temporary, and project
paths from the binary. The command rejects private paths or identifying PNG
metadata in the app and rejects known test-only commands. It gives the disk image
its own volume icon, then mounts the result to check the icon and the app
signature. ZIP creation omits extended attributes and resource forks. A failed
build removes stale release downloads rather than leaving an older file ready for
upload. Production never enables the test-only `e2e` feature.

The Apple Silicon bundle declares macOS 11.0 as its technical minimum, matching
the binary's architecture requirement. That declaration is not evidence of testing
on macOS 11. Older macOS versions still require compatibility checks.

Files appear under `src-tauri/target/release-assets/<version>/`:

- `Vauta_<version>_aarch64.dmg`;
- `Vauta_<version>_aarch64.app.zip`;
- `SHA256SUMS.txt`; and
- `RELEASE_NOTES.md`.

`RELEASE_NOTES.md` is the version's file from `docs/releases/` with its links to
repository files pointed at the release tag, because relative links do not work on a
GitHub release page.

Verify the disk image and ZIP contents, then perform the manual release checks in
[TESTING.md](../TESTING.md). Ad hoc signing does not establish Apple trust or
notarization. Downloaded copies may need approval through macOS Privacy & Security.
Do not disable Gatekeeper globally.

## Build the Linux packages

On x86-64 Ubuntu 22.04, or in its container, with the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), `rpm`, and `cpio`:

```sh
npm ci
npm run release:linux
```

Build on 22.04 because the app needs at least the glibc of the system that built it.
The command stops if the result needs a glibc newer than 2.35. It builds the `.deb` and
`.rpm`, unpacks both, and applies the same private-path, image-metadata, and test-command
checks as the macOS release. `Vauta_<version>_amd64.deb`, `Vauta-<version>-1.x86_64.rpm`,
and `SHA256SUMS-linux.txt` appear under
`src-tauri/target/release-assets/<version>-linux/`. The packages are not signed.

## Build the Windows installer

On x86-64 Windows, with the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
and [7-Zip](https://www.7-zip.org/) on `PATH`:

```sh
npm ci
npm run release:windows
```

The command builds the installer, unpacks it, and applies the same private-path,
image-metadata, and test-command checks as the macOS release. It also stops if the app needs
the separate Visual C++ runtime, which a new Windows PC does not have.
`Vauta_<version>_x64-setup.exe` and `SHA256SUMS-windows.txt` appear under
`src-tauri/target/release-assets/<version>-windows/`.

The installer is not signed. SmartScreen therefore shows "Windows protected your PC", and
people choose **More info**, then **Run anyway**. An unsigned file
[starts with no reputation in every version](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation),
so expect the warning on each release. Smart App Control can block the app without that
choice. Say both in the release notes. If a PC lacks the WebView2 runtime, the installer
downloads it from Microsoft.

## GitHub automation

`Check` runs `npm run check` on macOS for each pull request, including Dependabot's, and
when started manually from the Actions tab (`gh workflow run Check`). `Nightly` runs it for
`main` once a night if the latest commit has not been tested. Pushes to `main` do not start
it, so run `npm run check` locally too. Its token has read-only repository access.
Select `desktop_tests` on a manual run to verify the full desktop suite on the
hosted runner before tagging a release.
It uses the same macOS version as the release workflow, so keep the two in step.
Hosted desktop tests use a temporary display mode with room for the requested
window sizes. The wrapper keeps that mode active for the full unfiltered suite;
the runner restores it when the wrapper exits. Local display settings do not change.

`Windows check` builds, tests, and installs Vauta on a hosted Windows machine when started
manually (`gh workflow run "Windows check"`). It publishes nothing and has read-only
repository access.

`Draft macOS release` runs when a version tag is pushed or when started manually
against a commit with its matching version tag. It checks the tag and the icon
compiler, runs the quality gate and full desktop suite, builds the production
downloads, and retains them as workflow artifacts for seven days. It then creates a draft release with the DMG,
ZIP, and checksums. A separate job creates the draft from the verified artifact;
only that job can write release contents. Build and test jobs have read-only access.

The workflow never publishes a draft automatically. Review the downloads and
release notes before publishing it.

Right after publishing, start the Homebrew tap's update:

```sh
gh workflow run update-casks.yml --repo dreadloop/homebrew-tap
```

It updates the cask, audits it, test-installs the app, and pushes the change to the tap.
Confirm that the run succeeds. The tap also checks for new releases once a day, so a
missed step delays the Homebrew update instead of losing it.

`Linux packages` runs when a release is published. It builds the packages from the
release's tag in an Ubuntu 22.04 container, runs the frontend and Rust tests, installs the
`.deb`, checks that Vauta opens, and adds the files to the published release. It never
replaces a file that is already there. Starting it manually builds and checks the packages
without uploading them. Naming a release tag also adds them to that release, as long as the
version and app code match the tag.

`Windows installer` also runs when a release is published. It builds the installer from the
release's tag, runs the frontend and Rust tests, and installs, opens, and uninstalls Vauta on
Windows Server 2025 and on Windows 11 on ARM. Only then does it add the files to the published
release. A manual start works as it does for `Linux packages`.

The Linux and Windows files appear some time after you publish, so check that both jobs
succeeded. They start only for a release that a person publishes. GitHub does not start
workflows for events that another workflow causes with its own token.

macOS build and test jobs run on macOS; the draft-release job runs on Ubuntu. Validate
the workflow logs and downloaded artifacts as part of each release.

Dependabot opens one pull request a month each for npm, Cargo, and Actions updates.
Review and test them; dependency updates are not merged automatically. The pull request
check runs only on macOS, so also run `Windows check` for Cargo updates. Dependabot skips
new versions of `windows`, `webview2-com`, and `windows-sys`, which should match the ones
Tauri uses.

## Advisory review

Run a maintained secret scanner over the repository history and check
the npm and Rust lockfiles before release. Keep one-off audit evidence local.

As of 1.4.6, `cargo audit` reports advisories that affect only code outside the macOS
and Windows apps, most of it in the Linux packages: `quick-xml` 0.39.4 denial-of-service advisories through Linux's
`wayland-scanner`, `zbus` 5.18.0 and `zvariant` 5.13.1 denial-of-service advisories
and `event-listener` 5.4.1 and `glib` 0.18.5 unsoundness notices in the Linux stack, a
`tao` 0.35.3 unsoundness notice in its Linux and BSD code, and unmaintained
`zvariant`, `zvariant_derive`, `zbus_names`, and `chrono` (Linux) and
`proc-macro-error` (build time). The macOS graph includes `quick-xml` 0.41.0, which
has no advisory, and unmaintained `unic-*` dependencies. The Windows graph has the same
unmaintained dependencies and no others. The lockfile also holds two
withdrawn releases outside the macOS and Windows graphs: `async-executor` 1.14.0 and
`field-offset` 0.3.6. Review the current advisory database and the affected
target's normal/build dependencies before each release. Do not describe the full Rust
lockfile as free of advisories.

## Future notarized downloads

Developer ID signing and notarization can simplify first launch for public macOS
downloads. Review identity disclosure before choosing that setup. Apple's
[Developer ID certificate policy](https://images.apple.com/certificateauthority/pdf/Apple_Developer_ID_CPS_v3.2.pdf)
associates the certificate with the subscriber's individual or organization name.
A pseudonymous GitHub account does not conceal that signing identity.

The current release command deliberately uses ad hoc signing and discards
Apple credentials. Changing that policy requires updating the command, workflow,
documentation, and tests. Never commit certificates, private keys, or passwords.

See [Tauri's signing guide](https://v2.tauri.app/distribute/sign/macos/) for the
Developer ID and notarization requirements.
