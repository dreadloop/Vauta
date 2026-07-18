# Vauta

Vauta is a lightweight, local-first MP3 tag editor for personal music compilations. Edit titles, artists, albums, filenames, and cover art in a simple spreadsheet-like interface, then save changes directly to your files.

Vauta intentionally does **not** retrieve metadata automatically, identify tracks, or attempt enterprise-scale library management. It is for quickly tidying MP3s you already own and understand—not for replacing heavyweight automated tagging suites.

## Privacy

Vauta keeps your music and metadata on your computer. It has no account system, telemetry, analytics, cloud sync, or automated metadata lookup. The application does not upload your files or contact a metadata service.

## What it supports

- Opening individual MP3s or recursively importing folders
- Editing title, artist, album, filename, and front cover art
- Multi-cell editing, copy/paste, undo/redo, sorting, and drag-and-drop
- Replacing cover art with one front-cover image, or preserving existing artwork when cover art is not changed
- Per-file save results: failed files remain unchanged and successful files are reported separately

## Safety model

Before each save, Vauta creates and validates a sibling staging copy. Only after its tag write succeeds does it swap that staged file into place; the original is retained as a temporary rollback copy until the replacement succeeds. If Vauta cannot read an existing ID3 tag, it reports that file as an error instead of replacing its metadata with blank values.

The **Strip metadata** option is intentionally destructive: it starts the file with a new, minimal ID3 tag containing the fields currently shown in Vauta. Use it only when that is what you want.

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

## Scaling large libraries

The MVP renders every loaded track and retains full list snapshots for undo, so very large libraries will eventually become slow or memory-hungry. Recommended future improvements, in order:

1. **Virtualize the table rows.** Render only visible rows plus a small buffer. This gives the largest responsiveness improvement, but complicates cell selection, keyboard navigation, and variable row measurements.
2. **Stream directory discovery and tag parsing in batches.** Show tracks as they are discovered and yield between batches. This reduces startup stalls, but needs cancellation, incremental sorting, and more detailed progress reporting.
3. **Use operation-based undo instead of full snapshots.** Store only changed cell values and affected row IDs. This sharply reduces memory use, but makes multi-row edits and remove/restore operations more involved.
4. **Set explicit import and artwork limits.** Cap total tracks per import, encoded image bytes, and decoded image dimensions. This protects against accidental huge folders and decompression bombs, with the trade-off that unusually large legitimate imports/images need a clear user-facing error.

## License

Vauta is released under the [MIT License](LICENSE).
