// Format-specific native code lives in src-tauri/src/audio_metadata.rs: tag
// reads, field setters, artwork, and tag writes. Journeys that depend on those
// differences run against every format. Journeys whose code paths are the same
// for every format run in one assigned format, and the release suite
// (`npm run test:e2e:full`) runs every journey in every format.
export const audioFormats = Object.freeze(["MP3", "M4A", "FLAC"]);

export function journeyFormats(assignedFormat, fullMatrix) {
  if (assignedFormat === undefined || fullMatrix) return audioFormats;
  if (!audioFormats.includes(assignedFormat)) throw new Error(`Unknown audio format: ${assignedFormat}`);
  return [assignedFormat];
}
