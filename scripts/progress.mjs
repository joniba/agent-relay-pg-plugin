export async function withProgress(label, action, {
  write = console.log, now = () => performance.now(), intervalMs = 15_000,
} = {}) {
  const started = now();
  write(`${label}...`);
  const timer = setInterval(() => {
    write(`${label}... still running (${Math.floor((now() - started) / 1000)}s elapsed).`);
  }, intervalMs);
  timer.unref?.();
  try { return await action(); }
  finally { clearInterval(timer); }
}
