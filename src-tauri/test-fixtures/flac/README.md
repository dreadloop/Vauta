# FLAC test fixture

`tagged.flac.hex` encodes a short synthetic 440 Hz mono tone. It contains
Vorbis Comments (including multiple Artist values and an unrelated Comment), a
track total, front/back PNG pictures, a seek table, and padding. Tests decode the
hex into isolated temporary files and verify that metadata edits preserve every
audio-frame byte and unrelated metadata.

Both pictures use `e2e/original-artwork.png`, a dedicated 32-by-32 test image.
Run `npm run fixtures:artwork` at the repository root to regenerate the artwork
from `e2e/artwork-source/`. This replaces only picture image payloads and their
length fields, preserving picture types, other metadata, and audio frames.
