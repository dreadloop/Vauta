# Vauta

Vauta is a lightweight, local-first MP3 tag editor for personal music compilations. Edit titles, artists, albums, filenames, and cover art in a simple spreadsheet-like interface, then save changes directly to your files.

Vauta intentionally does **not** retrieve metadata automatically, identify tracks, or attempt enterprise-scale library management. It is for quickly tidying MP3s you already own and understand—not for replacing heavyweight automated tagging suites.

## Privacy

Vauta keeps your music and metadata on your computer. It has no account system, telemetry, analytics, cloud sync, or automated metadata lookup. The application does not upload your files or contact a metadata service.

## What it supports

- Opening individual MP3s or recursively importing folders with live status progress
- Opening associated MP3 files from Finder, Explorer, and Linux desktop environments
- Editing title, artist, album, filename, and front cover art
- Multi-cell editing, cross-platform desktop clipboard copy/paste, undo/redo, sorting, and drag-and-drop
- Replacing cover art with one front-cover image, or preserving existing artwork when cover art is not changed
- Per-file save results: failed files remain unchanged and successful files are reported separately

## Safety model

Before each save, Vauta creates and validates a sibling staging copy. Only after its tag write succeeds does it swap that staged file into place; the original is retained as a temporary rollback copy until the replacement succeeds. If Vauta cannot read an existing ID3 tag, it reports that file as an error instead of replacing its metadata with blank values.

## Development

Prerequisites: Node.js, Rust, and the platform prerequisites for [Tauri v2](https://v2.tauri.app/start/prerequisites/).

```sh
npm install
npm run dev
```

Create a distributable build with:

```sh
npm run build
```

## Testing

Run the complete frontend and Rust test suite with:

```sh
npm test
```

Run the tests plus Rust's static checks with:

```sh
npm run check
```

Run the isolated desktop golden-path test with:

```sh
npm run test:e2e
```

The save-path tests create isolated MP3s in temporary directories and never use files from your music library. See [TESTING.md](TESTING.md) for the test layers, focused commands, and current coverage boundaries.

## Scaling large libraries

Vauta processes import requests through one FIFO workload and reads tags on a bounded background worker pool, while preserving deterministic file order. A session accepts at most 50,000 unique tracks and reports clearly if that limit stops a scan. Progress updates are coalesced before rendering, the table mounts only visible rows plus a small buffer, and embedded artwork previews are generated only when a row becomes visible. Matching artwork shares one content-addressed 96-pixel thumbnail in a bounded cache, while cache misses are coalesced so the same image is not decoded concurrently. Pending artwork work is bounded, stale off-screen thumbnail requests are discarded, and deliberate copy, edit, and full-preview requests retain priority. This keeps imports and scrolling responsive without changing the editing workflow or writing a full-size temporary image for every visible track.

If the operating system prevents part of a folder from being inspected, Vauta finishes importing everything accessible and reports the incomplete scan in the status bar. An optional details dialog lists up to the first 100 distinct inaccessible paths and reasons while keeping the complete failure count.

Artwork supplied by the user is still normalized into a session-temporary JPEG. Clipboard images are transferred to the backend as raw bytes, avoiding Base64 expansion and encode/decode work. The temporary file is needed to preview, copy, undo, and safely apply the replacement during save. Vauta removes these full-quality temporary files during the session once no live track, undo/redo entry, or active operation can still use them, while startup and exit cleanup remain as fallbacks. Untouched embedded artwork keeps its original bytes inside the MP3; Vauta extracts the full-quality image only when an operation such as copy or edit actually needs it.

Artwork files are read through capped handles, and byte, dimension, decoded-pixel, and decoder-allocation limits are enforced across pasted, selected, dropped, embedded-preview, full-quality extraction, clipboard-copy, and save paths.

## License

Vauta is released under the [MIT License](LICENSE).
