// Native controls keep their point size while WebKit zooms the command row.
export function createWindowChrome({ appWindow, document, platform, onError = console.error }) {
  if (!platform.startsWith("Mac")) return { ready: Promise.resolve(), setZoom() {} };
  const root = document.documentElement;
  root.dataset.platform = "macos";
  const setZoom = percent => root.style.setProperty("--window-controls-inset", `${72 * 100 / percent}px`);
  setZoom(100);
  let running = false;
  let pending = false;
  const refresh = async () => {
    pending = true;
    if (running) return;
    running = true;
    try {
      while (pending) {
        pending = false;
        const fullscreen = await appWindow.isFullscreen();
        // A resize during the query can mark a newer native transition.
        if (!pending) root.dataset.fullscreen = String(fullscreen);
      }
    } catch (error) {
      onError(`Could not update window controls: ${error}`);
    } finally {
      running = false;
    }
  };
  const ready = appWindow.onResized(refresh).then(refresh);
  return { ready, setZoom };
}
