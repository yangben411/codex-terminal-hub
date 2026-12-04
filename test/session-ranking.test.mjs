import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionUsageTracker } from "../session-ranking.mjs";

const s = (name, activity) => ({ name, activity });

test("Top 3 stay stable during rapid switching while #4+ sort by latest activity", () => {
  const tracker = new SessionUsageTracker();
  const base = 1_800_000_000_000;
  for (const [idx, name] of ["alpha", "beta", "gamma"].entries()) {
    const t = base + idx * 1000;
    tracker.recordVisit(name, t);
    tracker.recordInput(name, t + 100);
    tracker.recordActiveSeconds(name, 180, t + 200);
  }
  const initial = tracker.rank([
    s("alpha", base / 1000),
    s("beta", base / 1000 + 1),
    s("gamma", base / 1000 + 2),
    s("delta", base / 1000 - 500),
    s("epsilon", base / 1000 - 900),
  ], base + 5000);
  assert.deepEqual(initial.slice(0, 3).map((x) => x.name), ["gamma", "beta", "alpha"]);

  // Rapidly switching to alpha and briefly peeking at epsilon must NOT
  // reshuffle Top 3, while epsilon moves up to #4 right below Top 3.
  const t2 = base + 60_000;
  tracker.recordVisit("alpha", t2);
  tracker.recordInput("alpha", t2 + 100);
  tracker.recordVisit("epsilon", t2 + 200);
  const afterPeek = tracker.rank([
    s("alpha", t2 / 1000),
    s("beta", base / 1000 + 1),
    s("gamma", base / 1000 + 2),
    s("delta", base / 1000 - 500),
    s("epsilon", t2 / 1000 + 1),
  ], t2 + 1000);
  assert.deepEqual(afterPeek.map((x) => x.name), ["gamma", "beta", "alpha", "epsilon", "delta"]);
});

test("sustained usage in a 4th session promotes it into Top 3 and 3-hour window expires stale slots", () => {
  const tracker = new SessionUsageTracker();
  const t0 = 1_800_000_000_000;
  tracker.recordVisit("a", t0);
  tracker.recordVisit("b", t0 + 1000);
  tracker.recordVisit("c", t0 + 2000);
  tracker.rank([s("a", 10), s("b", 20), s("c", 30), s("d", 5)], t0 + 3000);

  // Heavy usage of "d" (multiple visits, inputs, and 10 active minutes) promotes "d" into Top 3.
  for (let i = 0; i < 3; i++) {
    const t = t0 + (i + 1) * 30_000;
    tracker.recordVisit("d", t);
    tracker.recordInput("d", t);
    tracker.recordActiveSeconds("d", 120, t);
  }
  const promoted = tracker.rank([s("a", 10), s("b", 20), s("c", 30), s("d", 100)], t0 + 120_000);
  assert.ok(promoted.slice(0, 3).some((x) => x.name === "d"), "heavily used challenger promotes into Top 3");

  // After > 3 hours with no usage, old Top 3 expire and fall back to latest activity order.
  const expiredAt = t0 + 3 * 60 * 60 * 1000 + 10 * 60 * 1000;
  const afterWindow = tracker.rank([s("a", 10), s("b", 500), s("c", 30), s("d", 100)], expiredAt);
  assert.deepEqual(afterWindow.map((x) => x.name), ["b", "d", "c", "a"]);
});

test("persists and reloads Top 3 and 3-hour buckets across service restarts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "session-ranking-"));
  try {
    const file = path.join(dir, "usage.json");
    const now = Date.now();
    const first = new SessionUsageTracker({ file });
    first.recordVisit("proj-1", now - 2000);
    first.recordActiveSeconds("proj-1", 120, now - 1000);
    first.recordVisit("proj-2", now - 1000);
    first.rank([s("proj-1", 1), s("proj-2", 2), s("proj-3", 0)], now);
    await first.save();

    const reloaded = new SessionUsageTracker({ file });
    await reloaded.load();
    const ranked = reloaded.rank([s("proj-1", 1), s("proj-2", 2), s("proj-3", 999)], now + 1000);
    assert.deepEqual(ranked.slice(0, 2).map((x) => x.name), ["proj-1", "proj-2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
