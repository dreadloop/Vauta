# M4A test fixtures

`aac.m4a.hex` and `alac.m4a.hex` encode short, synthetic 440 Hz and 660 Hz sine
tones. They contain no user-owned audio or identifying metadata. Both were
generated with FFmpeg 8.0.1 and tagged with fixed test values for title, artist,
album, album artist, genre, and track number. Tests decode the hexadecimal text
into isolated temporary files before reading or writing it.

Regenerate them with equivalent commands that use the `aac` and `alac` encoders,
respectively, then convert the results with `xxd -p -c 64`. The checked-in text
keeps the test suite independent of FFmpeg at runtime.
