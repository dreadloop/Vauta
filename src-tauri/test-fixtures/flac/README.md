# FLAC test fixture

`tagged.flac.hex` encodes a short synthetic 440 Hz mono tone. It contains
Vorbis Comments (including multiple Artist values and an unrelated Comment), a
track total, front/back PNG pictures, a seek table, and padding. Tests decode the
hex into isolated temporary files and verify that metadata edits preserve every
audio-frame byte and unrelated metadata.
