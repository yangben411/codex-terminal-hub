import assert from "node:assert/strict";
import { test } from "node:test";
import {
  abortableDelay,
  historyRetryDelay,
  isFatalHistoryPageError,
  pollPendingHistory,
  retryUntilHistoryReady,
  timeoutSignal,
} from "../src/history-retry.js";

test("historyRetryDelay grows monotonically and respects maxMs", () => {
  assert.equal(historyRetryDelay(1, { baseMs: 500, maxMs: 3000, factor: 2 }), 500);
  assert.equal(historyRetryDelay(2, { baseMs: 500, maxMs: 3000, factor: 2 }), 1000);
  assert.equal(historyRetryDelay(3, { baseMs: 500, maxMs: 3000, factor: 2 }), 2000);
  assert.equal(historyRetryDelay(4, { baseMs: 500, maxMs: 3000, factor: 2 }), 3000);
});

test("pollPendingHistory keeps polling past slow resize/capture windows until ready", async () => {
  let polls = 0;
  const result = await pollPendingHistory(
    async () => ({ pending: true, retryAfterMs: 10 }),
    async () => {
      polls += 1;
      return polls < 4
        ? { pending: true, retryAfterMs: 10 }
        : { pending: false, content: "ok\n", snapshotId: "s1" };
    },
    { minDelayMs: 10, maxDelayMs: 25, maxWaitMs: 2000 },
  );
  assert.equal(polls, 4);
  assert.equal(result.pending, false);
  assert.equal(result.content, "ok\n");
});

test("retryUntilHistoryReady keeps retrying transient failures until success", async () => {
  let calls = 0;
  const retries = [];
  const snapshot = await retryUntilHistoryReady(
    async (attempt) => {
      calls = attempt;
      return attempt < 4 ? null : { snapshotId: "ready-4", content: "history" };
    },
    {
      baseMs: 10,
      maxMs: 25,
      onRetry: (attempt, delayMs) => retries.push({ attempt, delayMs }),
    },
  );
  assert.equal(calls, 4);
  assert.equal(retries.length, 3);
  assert.equal(snapshot.snapshotId, "ready-4");
});

test("retryUntilHistoryReady stops immediately when user returns to live (signal abort)", async () => {
  const controller = new AbortController();
  let calls = 0;
  const promise = retryUntilHistoryReady(
    async () => {
      calls += 1;
      if (calls === 2) setTimeout(() => controller.abort(), 10);
      return null;
    },
    { signal: controller.signal, baseMs: 200, maxMs: 500 },
  );
  const result = await promise;
  assert.equal(result, null);
  assert.equal(calls, 2);
});

test("timeoutSignal aborts on parent abort and cleans up timer", async () => {
  const parent = new AbortController();
  const wrapped = timeoutSignal(5000, parent.signal);
  assert.equal(wrapped.signal.aborted, false);
  parent.abort(new Error("cancelled"));
  assert.equal(wrapped.signal.aborted, true);
  assert.equal(await abortableDelay(50, wrapped.signal), false);
  wrapped.cleanup();
});

test("isFatalHistoryPageError distinguishes expired 410/404 from retryable network errors", () => {
  assert.equal(isFatalHistoryPageError(Object.assign(new Error("Gone"), { status: 410 })), true);
  assert.equal(isFatalHistoryPageError(Object.assign(new Error("Missing"), { status: 404 })), true);
  assert.equal(isFatalHistoryPageError(new Error("History snapshot changed; return to live and reopen history.")), true);
  assert.equal(isFatalHistoryPageError(Object.assign(new Error("Unavailable"), { status: 503 })), false);
  assert.equal(isFatalHistoryPageError(new Error("The operation timed out.")), false);
  assert.equal(isFatalHistoryPageError(new TypeError("Load failed")), false);
});
