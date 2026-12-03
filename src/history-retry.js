// Pure retry, polling and cancellation helpers for terminal history loading.

export function historyRetryDelay(attempt, { baseMs = 1000, maxMs = 10000, factor = 1.8 } = {}) {
  const step = Math.max(0, Math.floor(Number(attempt) || 1) - 1);
  return Math.min(maxMs, Math.round(baseMs * (factor ** Math.min(step, 8))));
}

export function timeoutSignal(timeoutMs, parentSignal = null) {
  const controller = new AbortController();
  let timer = null;
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    if (parentSignal) parentSignal.addEventListener("abort", onParentAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

export function abortableDelay(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollPendingHistory(
  fetchInitial,
  fetchPoll,
  { signal = null, maxWaitMs = 15000, minDelayMs = 200, maxDelayMs = 1000 } = {},
) {
  let snapshot = await fetchInitial();
  const deadline = Date.now() + maxWaitMs;
  while (snapshot?.pending) {
    if (signal?.aborted) return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const suggested = Number(snapshot.retryAfterMs) || 250;
    const waitMs = Math.min(remaining, Math.min(maxDelayMs, Math.max(minDelayMs, suggested)));
    if (!(await abortableDelay(waitMs, signal))) return null;
    snapshot = await fetchPoll();
  }
  return snapshot;
}

export async function retryUntilHistoryReady(
  runAttempt,
  {
    shouldContinue = () => true,
    isPaused = () => false,
    onRetry = () => {},
    signal = null,
    baseMs = 800,
    maxMs = 5000,
    pauseCheckMs = 1000,
  } = {},
) {
  let attempt = 0;
  while (!signal?.aborted && shouldContinue()) {
    if (isPaused()) {
      if (!(await abortableDelay(pauseCheckMs, signal))) return null;
      continue;
    }
    const result = await runAttempt(attempt + 1);
    if (signal?.aborted || !shouldContinue()) return null;
    if (result) return result;
    attempt += 1;
    const delayMs = historyRetryDelay(attempt, { baseMs, maxMs });
    onRetry(attempt, delayMs);
    if (!(await abortableDelay(delayMs, signal))) return null;
  }
  return null;
}

export function isFatalHistoryPageError(error) {
  if (!error) return false;
  if (error.status === 410 || error.status === 404) return true;
  const message = `${error.message || error}`;
  return message.includes("History snapshot changed") || message.includes("History snapshot expired");
}
