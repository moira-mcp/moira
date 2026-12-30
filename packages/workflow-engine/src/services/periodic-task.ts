/** Stop scheduling immediately, then let the active database operation finish. */
export function startPeriodicTask(
  intervalMs: number,
  run: () => Promise<void>,
  failed: (error: unknown) => void,
): () => Promise<void> {
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (active) return;
    active = run()
      .catch(failed)
      .finally(() => {
        active = undefined;
      });
  }, intervalMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await active;
  };
}
