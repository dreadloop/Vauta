import { copyFileSync } from "node:fs";
import path from "node:path";

import { createFlacFixture, readFlacFixture } from "./flac-fixture.js";
import { createM4aFixture, readM4aFixture } from "./m4a-fixture.js";
import { createFixture, readFixture, removeFixtureDirectory } from "./mp3-fixture.js";

export function createMixedFixture() {
  const mp3 = createFixture({ withFilenameConflict: true });
  const m4a = createM4aFixture();
  const flac = createFlacFixture();
  const m4aPath = path.join(mp3.directory, "Mixed M4A.m4a");
  const flacPath = path.join(mp3.directory, "Mixed FLAC.flac");
  copyFileSync(m4a.fixturePath, m4aPath);
  copyFileSync(flac.fixturePath, flacPath);
  removeFixtureDirectory(m4a.directory);
  removeFixtureDirectory(flac.directory);
  return {
    ...mp3,
    fixturePaths: [mp3.fixturePath, m4aPath, flacPath],
    m4aPath,
    flacPath,
    m4aAudioHash: readM4aFixture(m4aPath).audioHash,
    flacAudioHash: readFlacFixture(flacPath).audioHash,
    read(filePath) {
      switch (path.extname(filePath).toLowerCase()) {
        case ".m4a": return readM4aFixture(filePath);
        case ".flac": return readFlacFixture(filePath);
        default: return readFixture(filePath);
      }
    },
  };
}
