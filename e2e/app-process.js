export async function stopApp(app, timeout = 3_000) {
  if (!app.pid || app.exitCode !== null || app.signalCode !== null) return;
  const exited = new Promise(resolve => app.once("exit", resolve));
  let timer;
  app.kill("SIGTERM");
  try {
    await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, timeout); })]);
    if (app.exitCode === null && app.signalCode === null) {
      app.kill("SIGKILL");
      await exited;
    }
  } finally {
    clearTimeout(timer);
  }
}
