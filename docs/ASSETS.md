# Project assets

Vauta's music label app artwork was drawn for this project. The project
distributes that artwork under its [MIT license](../LICENSE).

[`src-tauri/icons/signal-label.svg`](../src-tauri/icons/signal-label.svg) is the editable vector
source. Run `npm run icons:generate` after changing it. The existing Tauri CLI
generates `icon-source.png`, the desktop PNG/ICNS/ICO files, the Linux PNG family,
`app-icon-large.png`, and the transparent foreground in the editable `GlassIcon.icon` package. It
creates temporary mobile and Windows Store outputs but does not retain them.
The generator removes its temporary directory after success or failure.

[`disk-image.svg`](../src-tauri/icons/disk-image.svg) is the icon of the mounted macOS
disk image, a record with an eject badge. `disk-image-small.svg` is a simpler drawing for
16 and 32 points, without grooves and with a larger label. The generator combines both into
`disk-image.icns`. They carry their own copy of the note; `test/release.test.js` fails if it
differs from `signal-label.svg`. The Tauri bundler can only reuse the app icon there, so
`npm run release:macos` replaces it in the finished image. Images from `npm run build` keep
the app icon.

The level tag has a single graphite music note and a Honey to ember gradient
(`#ffe178`, `#f4a13c`, `#c75b26`). The stem's center aligns with the icon's
horizontal center. The note is opaque so Icon Composer does not
add lighting around internal transparent edges. Legacy macOS and frontend images
place it on a dark rounded tile with a transparent inset. Icon Composer uses the
same mark on its own dark tile, centered without a baked-in background.
The bundle icon list includes `GlassIcon.icon` so the Tauri bundler compiles it
into `Assets.car` with Xcode 26 or newer. Tauri supplies the compiled asset name
in the bundle's `Info.plist`; the ICNS remains the fallback for older macOS.
The macOS release command requires a nonempty catalog with an icon image matching
the bundle reference. Hosted releases use macOS 26 and select Xcode 26.4.1 explicitly,
because the icon compiler in Xcode 26.5 and 26.6 crashes on any Icon Composer file.
The release workflow repeats the bundler's compiler arguments before its test steps
to fail early. The Tauri CLI inherits Node's close-on-exec standard input, so the
bundler starts `actool` with standard input closed and the icon compiler fails to
read the icon (tauri-apps/tauri#15315, still open upstream). Both `npm run build`
and the release command put a wrapper first on `PATH` that reattaches standard
input and delegates to the selected Xcode. A failed compile can leave an `ibtoold`
daemon that breaks later compiles; run `killall ibtoold` before retrying.
Windows uses the freestanding gradient tag in `icon.ico`. Linux uses
a solid amber face and a small darker front profile in `icons/linux/`; its platform
configuration selects these PNGs. All platform versions share the editable tag
and note geometry. The formatter window's header uses `app-icon-large.png` on
every platform. The editor's empty screen draws the tag and note inline in
`index.html` without the dark tile, so the mark stays visible on the dark theme.
The generator does not write that inline copy: update it by hand when the tag or
note geometry changes. `test/visual-system.test.js` fails if its paths or
gradient differ from `signal-label.svg`.
Generated mobile and Windows Store icon sets are not needed by this project.

The action symbols in `index.html` use static SVG geometry from Lucide 1.8.0,
with project-specific adjustments to proportions, connected outlines, and
command details.
They inherit the existing icon sizes, rounded strokes, and `currentColor`; no
icon library runs in the app. Shared toolbar and context-menu commands use the
same symbol. The artwork placeholder, loading, warning, and Replace field
symbols use unmodified Lucide geometry (`music`, `loader-circle`,
`triangle-alert`, and `corner-down-right`). `main.js` clones the grid's symbols
from the `grid-symbols` template in `index.html`; the formatter's warning dialog
carries its own copy in `formatter.html`. Lucide's ISC license and its inherited Feather MIT notice are in
the bundled [third-party notices](THIRD_PARTY_NOTICES.html). The maintained
notice template in `scripts/licenses.hbs` retains those terms when Rust notices
are regenerated.

The original and replacement artwork in `e2e/` are dedicated test images,
independent of the app logo. Their editable SVGs are in `e2e/artwork-source/`.
Run `npm run fixtures:artwork` to regenerate the 32-by-32 original and 96-by-96
replacement PNGs and the FLAC fixture's front/back image payloads. The generator
preserves all other FLAC metadata and audio bytes.

The MP3 fixtures are generated in tests, and the checked-in M4A and FLAC fixtures
are synthetic tones. No personal
music or commercial recordings are included. The fixture READMEs describe their
contents and generation.

The README images in [`images/`](images) are captures of the app. Their tracks,
artists, albums, and cover art are invented, and the audio is generated tones.
[Capture notes](images/CAPTURE.md) describe how to recapture them.

Image files omit generation identifiers, timestamps, and other identifying
metadata. This does not change their pixels.

Rust dependency attribution and license terms are also in
[third-party notices](THIRD_PARTY_NOTICES.html). Those upstream credits are
separate from the project's artwork.
