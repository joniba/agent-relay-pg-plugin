export async function withProgress(label, action, {
  write = console.log, now = () => performance.now(), intervalMs = 15_000, signal, cancelMessage,
} = {}) {
  signal?.throwIfAborted();
  const started = now();
  write(`${label}...`);
  const timer = setInterval(() => {
    write(`${label}... still running (${Math.floor((now() - started) / 1000)}s elapsed).`);
  }, intervalMs);
  timer.unref?.();
  const onAbort = () => {
    clearInterval(timer);
    if (cancelMessage) write(cancelMessage);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try { return await action(); }
  finally {
    clearInterval(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
