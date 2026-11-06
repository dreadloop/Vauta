import { createCoverStore } from "../../cover-store.js";
import { embeddedArtworkKey } from "../../track-state.js";

export const settle = () => new Promise(resolve => setImmediate(resolve));

export function coverTrack(id, values = {}) {
  return { id, filename: `track-${id}.mp3`, path: `/music/track-${id}.mp3`, coverPath: "", coverKey: embeddedArtworkKey, hasArtwork: true, ...values };
}

// Creates the real store with fakes for everything main.js injects. `session`
// is the object main.js passes as getSession(); tests change it the way the
// editor would, for example by pushing history actions or removing a track.
export function coverStoreHarness({
  tracks = [], undo = [], redo = [], invoke: handleInvoke = async () => { throw new Error("Unexpected invoke"); },
} = {}) {
  const session = { tracks, tracksById: new Map(tracks.map(track => [track.id, track])), undo, redo };
  const invokes = [];
  const statuses = [];
  const invalidated = [];
  const counts = { renders: 0 };
  const store = createCoverStore({
    invoke: (command, args) => {
      invokes.push([command, args]);
      return handleInvoke(command, args);
    },
    status: text => statuses.push(text),
    getSession: () => session,
    invalidateCells: (trackId, fields) => invalidated.push([trackId, fields]),
    scheduleVirtualRender: () => { counts.renders += 1; },
  });
  return {
    store, session, invokes, statuses, invalidated, counts,
    commands: () => invokes.map(([command]) => command),
    removedBatches: () => invokes.filter(([command]) => command === "remove_temp_cover_images").map(([, args]) => args.paths),
  };
}

// A load handler whose calls stay pending until the test releases them, so
// tests can observe how many run at once and in what order.
export function controlledLoads() {
  const calls = [];
  let running = 0;
  let peak = 0;
  return {
    calls,
    handler: (command, args) => new Promise((resolve, reject) => {
      running += 1;
      peak = Math.max(peak, running);
      const entry = { command, path: args.path, resolve: value => { running -= 1; resolve(value); }, reject: error => { running -= 1; reject(error); } };
      calls.push(entry);
    }),
    running: () => running,
    peak: () => peak,
  };
}
