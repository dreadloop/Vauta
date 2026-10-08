# Project assets

The maintainer generated Vauta's app artwork for this project. The project
distributes that artwork under its [MIT license](../LICENSE).

`src-tauri/icons/icon-source.png` is the source image. The desktop icon files,
the editable `GlassIcon.icon` package, and the two root images derive from that
artwork. The macOS bundle includes `GlassIcon.icon` and references it in
`Info.plist`. The frontend uses `app-icon-large.png`; `app-icon.png` remains a
test fixture and is not packaged as a frontend asset. Generated mobile and
Windows Store icon sets are not needed by this project.

The replacement artwork in `e2e/` is a test image. The MP3 fixtures are generated
in tests, and the checked-in M4A and FLAC fixtures are synthetic tones. No personal
music or commercial recordings are included. The fixture READMEs describe their
contents and generation.

Image files omit generation identifiers, timestamps, and other identifying
metadata. This does not change their pixels.

Rust dependency attribution and license terms are in
[third-party notices](THIRD_PARTY_NOTICES.html). Those upstream credits are
separate from the project's artwork.
