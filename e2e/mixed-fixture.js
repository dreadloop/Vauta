import { copyFileSync } from "node:fs";
import path from "node:path";

import { createM4aFixture, readM4aFixture } from "./m4a-fixture.js";
import { createFixture, readFixture, removeFixtureDirectory } from "./mp3-fixture.js";

export function createMixedFixture() {
  const mp3 = createFixture({ withFilenameConflict: true });
  const m4a = createM4aFixture();
  const m4aPath = path.join(mp3.directory, "Mixed M4A.m4a");
  copyFileSync(m4a.fixturePath, m4aPath);
  removeFixtureDirectory(m4a.directory);
  return {
    ...mp3,
    fixturePaths: [mp3.fixturePath, m4aPath],
    m4aPath,
    m4aAudioHash: readM4aFixture(m4aPath).audioHash,
    read(filePath) {
      return path.extname(filePath).toLowerCase() === ".m4a"
        ? readM4aFixture(filePath)
        : readFixture(filePath);
    },
  };
}
