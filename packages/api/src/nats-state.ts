/**
 * Module-level NATS boot state flags shared across the API server.
 *
 * `natsBootFailed` is set when NATS connection/listener setup fails at startup
 * so /health reports HTTP 503 `degraded` instead of `healthy` ("Not configured")
 * while keeping direct unit tests that pass `eventBus = null` unaffected.
 */

let natsBootFailed = false;

function markNatsBootFailed(): void {
  natsBootFailed = true;
}

export function clearNatsBootFailed(): void {
  natsBootFailed = false;
}

export function hasNatsBootFailed(): boolean {
  return natsBootFailed;
}

export async function connectNatsAtBoot<T>(
  connectFn: () => Promise<T>,
  onError?: (error: unknown) => void,
): Promise<T | null> {
  try {
    const bus = await connectFn();
    clearNatsBootFailed();
    return bus;
  } catch (error) {
    markNatsBootFailed();
    onError?.(error);
    return null;
  }
}
