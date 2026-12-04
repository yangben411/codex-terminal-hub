import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

export class SessionUsageTracker {
  constructor({
    windowMs = THREE_HOURS_MS,
    bucketMs = FIVE_MINUTES_MS,
    topSlots = 3,
    visitCooldownMs = 20 * 1000,
    inputCooldownMs = 15 * 1000,
    reorderCooldownMs = 10 * 60 * 1000,
    visitWeight = 4,
    inputWeight = 5,
    minuteWeight = 3,
    file = null,
    log = () => {},
  } = {}) {
    this.windowMs = windowMs;
    this.bucketMs = bucketMs;
    this.topSlots = topSlots;
    this.visitCooldownMs = visitCooldownMs;
    this.inputCooldownMs = inputCooldownMs;
    this.reorderCooldownMs = reorderCooldownMs;
    this.visitWeight = visitWeight;
    this.inputWeight = inputWeight;
    this.minuteWeight = minuteWeight;
    this.file = file;
    this.log = log;
    this.sessions = new Map();
    this.pinnedTop = [];
    this.lastInternalSortAt = 0;
    this.dirty = false;
    this.saving = null;
  }

  async load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8"));
      if (Array.isArray(raw?.pinnedTop)) {
        this.pinnedTop = raw.pinnedTop.filter((name) => typeof name === "string").slice(0, this.topSlots);
      }
      if (Number.isFinite(raw?.lastInternalSortAt)) {
        this.lastInternalSortAt = raw.lastInternalSortAt;
      }
      if (raw?.sessions && typeof raw.sessions === "object") {
        const now = Date.now();
        for (const [name, entry] of Object.entries(raw.sessions)) {
          if (!Array.isArray(entry?.buckets)) continue;
          const buckets = entry.buckets
            .filter((b) => Number.isFinite(b?.start) && now - b.start <= this.windowMs)
            .map((b) => ({
              start: b.start,
              visits: Math.max(0, Number(b.visits) || 0),
              inputs: Math.max(0, Number(b.inputs) || 0),
              activeSec: Math.max(0, Number(b.activeSec) || 0),
            }));
          if (buckets.length) {
            this.sessions.set(name, {
              buckets,
              lastVisitAt: Number(entry.lastVisitAt) || 0,
              lastInputAt: Number(entry.lastInputAt) || 0,
            });
          }
        }
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.log("session usage load skipped", error.message || `${error}`);
      }
    }
  }

  async save() {
    if (!this.file || !this.dirty || this.saving) return this.saving;
    this.dirty = false;
    this.saving = (async () => {
      try {
        this.#pruneAll(Date.now());
        const payload = JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          pinnedTop: this.pinnedTop,
          lastInternalSortAt: this.lastInternalSortAt,
          sessions: Object.fromEntries(this.sessions),
        });
        await mkdir(path.dirname(this.file), { recursive: true });
        const temp = `${this.file}.tmp-${process.pid}`;
        await writeFile(temp, payload, { mode: 0o600 });
        await rename(temp, this.file);
      } catch (error) {
        this.dirty = true;
        this.log("session usage save failed", error.message || `${error}`);
      } finally {
        this.saving = null;
      }
    })();
    return this.saving;
  }

  #ensureRecord(name, now) {
    let record = this.sessions.get(name);
    if (!record) {
      record = { buckets: [], lastVisitAt: 0, lastInputAt: 0 };
      this.sessions.set(name, record);
    }
    this.#pruneRecord(record, now);
    const bucketStart = Math.floor(now / this.bucketMs) * this.bucketMs;
    let bucket = record.buckets.at(-1);
    if (!bucket || bucket.start !== bucketStart) {
      bucket = { start: bucketStart, visits: 0, inputs: 0, activeSec: 0 };
      record.buckets.push(bucket);
    }
    return { record, bucket };
  }

  #pruneRecord(record, now) {
    const cutoff = now - this.windowMs;
    while (record.buckets.length && record.buckets[0].start < cutoff) {
      record.buckets.shift();
    }
  }

  #pruneAll(now) {
    for (const [name, record] of this.sessions) {
      this.#pruneRecord(record, now);
      if (!record.buckets.length) this.sessions.delete(name);
    }
  }

  recordVisit(name, now = Date.now()) {
    if (!name) return;
    const { record, bucket } = this.#ensureRecord(name, now);
    if (record.lastVisitAt && now - record.lastVisitAt < this.visitCooldownMs) return;
    record.lastVisitAt = now;
    bucket.visits += 1;
    this.dirty = true;
  }

  recordInput(name, now = Date.now()) {
    if (!name) return;
    const { record, bucket } = this.#ensureRecord(name, now);
    if (record.lastInputAt && now - record.lastInputAt < this.inputCooldownMs) return;
    record.lastInputAt = now;
    bucket.inputs += 1;
    this.dirty = true;
  }

  recordActiveSeconds(name, seconds, now = Date.now()) {
    if (!name || !Number.isFinite(seconds) || seconds <= 0) return;
    const { bucket } = this.#ensureRecord(name, now);
    bucket.activeSec += Math.min(120, seconds);
    this.dirty = true;
  }

  remove(name) {
    if (!name) return;
    const hadSession = this.sessions.delete(name);
    const prevLen = this.pinnedTop.length;
    this.pinnedTop = this.pinnedTop.filter((item) => item !== name);
    if (hadSession || this.pinnedTop.length !== prevLen) this.dirty = true;
  }

  score(name, activitySec = 0, now = Date.now()) {
    const record = this.sessions.get(name);
    let recordedScore = 0;
    if (record) {
      this.#pruneRecord(record, now);
      const halfWindow = this.windowMs / 2;
      for (const bucket of record.buckets) {
        const age = Math.max(0, now - bucket.start);
        if (age > this.windowMs) continue;
        const decay = age <= halfWindow ? 1 : 0.65;
        const raw = (bucket.visits * this.visitWeight)
          + (bucket.inputs * this.inputWeight)
          + ((bucket.activeSec / 60) * this.minuteWeight);
        recordedScore += raw * decay;
      }
    }
    if (recordedScore > 0) return { score: recordedScore, recorded: true };

    const activityMs = (Number(activitySec) || 0) * 1000;
    const ageMs = now - activityMs;
    if (activityMs > 0 && ageMs >= 0 && ageMs <= this.windowMs) {
      // Cold-start seed strictly below 1 explicit visit (visitWeight = 4).
      return { score: 0.5 + (1 - ageMs / this.windowMs) * 1.5, recorded: false };
    }
    return { score: 0, recorded: false };
  }

  rank(sessions, now = Date.now()) {
    if (!Array.isArray(sessions) || sessions.length <= 1) return [...(sessions || [])];
    this.#pruneAll(now);

    const byName = new Map(sessions.map((session) => [session.name, session]));
    const metrics = new Map(
      sessions.map((session) => [session.name, this.score(session.name, session.activity, now)]),
    );
    const compareByScore = (leftName, rightName) => {
      const leftMetric = metrics.get(leftName);
      const rightMetric = metrics.get(rightName);
      if (rightMetric.score !== leftMetric.score) return rightMetric.score - leftMetric.score;
      const leftSession = byName.get(leftName);
      const rightSession = byName.get(rightName);
      return ((Number(rightSession.activity) || 0) - (Number(leftSession.activity) || 0))
        || leftName.localeCompare(rightName);
    };

    const previousTop = this.pinnedTop.join(",");
    // Keep only existing sessions that still have non-zero 3h score.
    this.pinnedTop = this.pinnedTop.filter(
      (name) => byName.has(name) && (metrics.get(name)?.score || 0) > 0,
    );

    const eligible = sessions
      .map((session) => session.name)
      .filter((name) => (metrics.get(name)?.score || 0) > 0)
      .sort(compareByScore);

    for (const candidate of eligible) {
      if (this.pinnedTop.length >= this.topSlots) break;
      if (!this.pinnedTop.includes(candidate)) this.pinnedTop.push(candidate);
    }

    // Challenger promotion into full Top-3 requires decisive margin over the
    // weakest incumbent (or replacing a cold-start unvisited fallback slot).
    while (this.pinnedTop.length === this.topSlots) {
      let weakestIndex = 0;
      for (let i = 1; i < this.pinnedTop.length; i++) {
        if (compareByScore(this.pinnedTop[weakestIndex], this.pinnedTop[i]) < 0) {
          weakestIndex = i;
        }
      }
      const weakestName = this.pinnedTop[weakestIndex];
      const weakestMetric = metrics.get(weakestName);
      const challengerName = eligible.find((name) => !this.pinnedTop.includes(name));
      if (!challengerName) break;
      const challengerMetric = metrics.get(challengerName);
      const replacesFallback = !weakestMetric.recorded && challengerMetric.recorded;
      const decisiveLead = challengerMetric.score >= (weakestMetric.score * 1.25) + 8;
      if (!replacesFallback && !decisiveLead) break;
      this.pinnedTop[weakestIndex] = challengerName;
    }

    // Stabilize internal #1/#2/#3 order: only reshuffle after cooldown AND
    // when a lower slot leads an upper slot by a wide margin.
    if (this.pinnedTop.length > 1 && now - this.lastInternalSortAt >= this.reorderCooldownMs) {
      let changed = false;
      for (let pass = 0; pass < this.pinnedTop.length - 1; pass++) {
        for (let i = 0; i < this.pinnedTop.length - 1; i++) {
          const upper = this.pinnedTop[i];
          const lower = this.pinnedTop[i + 1];
          const upperMetric = metrics.get(upper);
          const lowerMetric = metrics.get(lower);
          const swap = (!upperMetric.recorded && lowerMetric.recorded)
            || lowerMetric.score >= (upperMetric.score * 1.3) + 10;
          if (swap) {
            this.pinnedTop[i] = lower;
            this.pinnedTop[i + 1] = upper;
            changed = true;
          }
        }
      }
      if (changed) this.lastInternalSortAt = now;
    } else if (!this.lastInternalSortAt && this.pinnedTop.length > 0) {
      this.lastInternalSortAt = now;
    }

    if (this.pinnedTop.join(",") !== previousTop) this.dirty = true;

    const topSet = new Set(this.pinnedTop);
    const topSessions = this.pinnedTop.map((name) => byName.get(name)).filter(Boolean);
    const restSessions = sessions
      .filter((session) => !topSet.has(session.name))
      .sort((left, right) => ((Number(right.activity) || 0) - (Number(left.activity) || 0))
        || left.name.localeCompare(right.name));

    return [...topSessions, ...restSessions];
  }
}
