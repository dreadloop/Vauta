<p align="center">
  <img src="app-icon-large.png" width="144" alt="">
</p>

<h1 align="center">Vauta</h1>

<p align="center">Edit your music's tags and cover art like a spreadsheet.</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/editor-dark.png">
  <img src="docs/images/editor-light.png" width="900" alt="The Vauta editor listing twelve tracks with cover art, title, artist, album, and filename columns">
</picture>

Vauta opens your MP3, M4A, and FLAC files in a grid with one row per track, so you can fix
one cell or many at once. It runs on your computer, never uploads your files, and never
guesses metadata. You can edit:

- title, artist, album, album artist, genre, year, track and disc numbers, credits,
  comment, compilation, BPM, release details, and sort-order metadata;
- the audio filename, while preserving its extension; and
- one front-cover image.

It can open individual MP3, M4A, and FLAC files, recursively scan folders, accept files opened by the
operating system, and apply edits across multiple selected cells. Sorting,
copy/paste, drag-and-drop, find and replace, undo/redo, selective revert, light and dark
themes with an automatic system option, two row sizes, and cover previews that step from
track to track are built in.

![Selecting four artist cells, typing one name into all of them, and saving the changed tracks](docs/images/batch-edit.gif)

The separate **Automatic Filename Formatter** tool can rename an existing
library from Title, Artist, Album, Album Artist, Genre, Track #, Disc #, and Year tags saved on disk
without loading those files into the
editing grid or rewriting their tags.

Vauta does **not** identify songs, fetch metadata or cover art, play audio, organize a
library, sync to the cloud, or edit audio data. It has no accounts, analytics,
telemetry, or network-backed product features.

The default Spotify tag layout keeps the original compact Title, Artist, and Album
grid. An Apple Music layout adds Album Artist, Genre, and Track #, and a Custom
layout shows Title plus any of the other 25 fields. Switching layouts never
changes or discards metadata.
Spotify and Apple Music are field layouts; Vauta does not connect to either service.

## Start here

| If you want to… | Read |
| --- | --- |
| Use the app | [User guide](docs/USER_GUIDE.md) |
| See what changed | [Changelog](CHANGELOG.md) |
| Run or change the project | [Development guide](docs/DEVELOPMENT.md) |
| Understand the implementation | [Architecture](docs/ARCHITECTURE.md) |
| Change save, import, artwork, or editing behavior | [Safety invariants](docs/SAFETY_INVARIANTS.md) |
| Add or choose regression tests | [Testing guide](TESTING.md) |
| Contribute a change | [Contributing guide](CONTRIBUTING.md) |
| Report a security problem | [Security policy](SECURITY.md) |
| Prepare a download or release | [Release guide](docs/RELEASING.md) |

Agents working in this repository must also follow [AGENTS.md](AGENTS.md).

## Downloads

Vauta 1.4.6 targets Apple Silicon Macs. The app is ad hoc signed. See
[GitHub Releases](https://github.com/dreadloop/Vauta/releases) for published downloads and
the [release notes](docs/releases/1.4.6.md) for installation instructions and known limits.
Intel Mac downloads have not been verified.

To install with [Homebrew](https://brew.sh):

```sh
brew install --cask dreadloop/tap/vauta
```

macOS may block the first launch because the app is not notarized by Apple. If you trust
it, try to open Vauta once and dismiss the warning. Then open **System Settings → Privacy &
Security**, scroll to **Security**, and choose **Open Anyway**. On macOS 11 and 12, use
**System Preferences → Security & Privacy → General** instead. macOS may ask again after an
update. See [Apple's instructions](https://support.apple.com/en-us/102445).

On 64-bit Intel or AMD Linux, use the `.deb` on Ubuntu 22.04 or newer and Debian 12 or
newer, or the `.rpm` on Fedora. Testing covered the `.deb` on Ubuntu 22.04 and 24.04.
Install the downloaded file from its folder:

```sh
sudo apt install ./Vauta_*_amd64.deb
sudo dnf install ./Vauta-*.x86_64.rpm
```

On 64-bit Windows 10 or 11, download and open `Vauta_<version>_x64-setup.exe`.
It also runs on Windows 11 on ARM, which translates it. The installer needs no administrator
rights and adds Vauta to **Open with** without changing which app opens your music. Testing
covered Windows Server 2025 and Windows 11 on ARM.

The Windows app is not signed, so Windows shows "Windows protected your PC" when you open
the installer. Choose **More info**, then **Run anyway**. If Smart App Control is on, it can
block Vauta instead, and Windows
[has no exception for a single app](https://support.microsoft.com/en-us/windows/security/threat-malware-protection/smart-app-control-frequently-asked-questions).
Turning Smart App Control off removes its protection from every app.

## Quick start

Prerequisites:

- Node.js with npm;
- a Rust toolchain, 1.92 or newer; and
- the operating-system dependencies listed in the
  [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run dev
```

Build a local platform bundle:

```sh
npm run build
```

For downloads with signing and privacy checks, use `npm run release:macos`,
`npm run release:linux`, or `npm run release:windows` as described in the
[release guide](docs/RELEASING.md).

Run the standard local quality gate:

```sh
npm run check
```

The end-to-end desktop suite is separate because it builds and launches a
test-only application binary:

```sh
npm run test:e2e
```

## File safety

Saving is transactional. Vauta first prepares every eligible source file as a sibling
staging file and writes changed metadata there. It validates filename conflicts,
persists a recovery journal, moves the originals to temporary backups, installs all
staged replacements without overwriting an unexpected file, and only then marks
the transaction committed. An installation failure rolls the entire prepared
batch back. A startup recovery pass resolves an interrupted transaction.

A filename-only rename skips the tag rewrite. The staged file is a hard link when
the filesystem supports one and otherwise a byte-identical copy, so renaming a file
does not touch its metadata, cover art, or audio bytes. Filename-only MP3 saves preserve
the original tag version; metadata edits write ID3v2.4 and remove a legacy ID3v1 trailer.

Saving rejects files changed since import or their latest successful save; eligible
peers can still save. The error dialog offers **Save Vauta values** for each
externally changed file or all eligible files. This explicitly replaces supported
text tags with Vauta's current values, including hidden and blank fields. Cover art
changes only if edited in Vauta. Another disk change invalidates the retry.
Remove and reopen a row instead when you want to edit the latest disk values.

Files that fail before the transaction begins—for example because of malformed
ID3, M4A, or FLAC metadata, an invalid filename, or unreadable cover art—are reported individually and
excluded. Other successfully prepared files can still be committed together.

The Automatic Filename Formatter tool uses its own recoverable rename transaction. It
moves eligible originals through unique sibling temporary names, which permits
filename swaps and case-only changes without copying or rewriting audio contents.

This design protects the original audio payload, but any tool that writes files can
still encounter hardware, filesystem, or operating-system failures. Keep backups
of irreplaceable music.

## Supported inputs and limits

- Audio input: files whose extension is `.mp3`, `.m4a`, or `.flac`, case-insensitively. M4A
  containers may carry AAC or ALAC audio; Vauta never transcodes either codec.
- Image selection/drop: BMP, PNG, JPEG, or WebP. Embedded GIF cover art can be
  recognized and previewed when safe; user-supplied images are normalized to JPEG.
- One session: at most 50,000 unique tracks and 32 queued import requests.
- Session text: a 128 MiB reservation budget and at most 65,536 UTF-16 code units
  per editable field, or 262,144 for Comment and Lyrics. An oversized edit
  applies no changes.
- Encoded image files and embedded images: at most 32 MiB. Decoded clipboard
  images: at most 40 megapixels and 160 MB. Accepted user-supplied images are
  normalized to JPEG and resized to fit within 3000×3000.

See [Architecture](docs/ARCHITECTURE.md) for the runtime limits and ownership
model.

## Technology

Vauta is a Tauri v2 desktop app:

- a dependency-free HTML/CSS/JavaScript frontend;
- a Rust backend for dialogs, filesystem access, ID3/M4A/FLAC metadata processing, artwork handling,
  clipboard integration, recovery, and native application behavior; and
- Node's built-in test runner plus Rust unit/integration tests and an embedded
  WebDriver end-to-end suite.

## AI use

This project was written entirely by AI. I made most of the product and design
calls, but I haven't read or written a single line in this repo... except this one.

## License

[MIT](LICENSE)

See [Project assets](docs/ASSETS.md) for artwork and fixture provenance, and
third-party notices for the [macOS](docs/THIRD_PARTY_NOTICES.html) and
[Linux](docs/THIRD_PARTY_NOTICES_LINUX.html) dependency licenses.
