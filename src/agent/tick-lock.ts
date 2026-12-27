let tickRunning = false;

export async function withTickLock<T>(
  fn: () => Promise<T>,
): Promise<{ skipped: true } | { skipped: false; value: T }> {
  if (tickRunning) return { skipped: true };
  tickRunning = true;
  try {
    const value = await fn();
    return { skipped: false, value };
  } finally {
    tickRunning = false;
  }
}
