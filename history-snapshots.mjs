import { randomUUID } from "node:crypto";

// Pages are slices of one capture, never offsets into a moving tmux screen.
export class HistorySnapshots {
  constructor({ maxBytes = 128 * 1024 * 1024, maxEntries = 256 } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.bytes = 0;
    this.entries = new Map();
  }

  #evictCandidate(preferUnpinned) {
    if (preferUnpinned) {
      for (const [key, entry] of this.entries) {
        if (!entry.reader && !entry.paginated) return key;
      }
    }
    return this.entries.keys().next().value;
  }

  create(session, content, metadata, pageLines, { reader = false } = {}) {
    const bytes = Buffer.byteLength(content);
    if (bytes > this.maxBytes) throw new Error("History snapshot exceeds memory budget");
    const rows = content.split("\n");
    if (rows.at(-1) === "") rows.pop();
    if (reader) {
      for (const entry of this.entries.values()) {
        if (entry.session === session) entry.reader = false;
      }
    }
    const snapshotId = randomUUID();
    while (this.bytes + bytes > this.maxBytes || this.entries.size >= this.maxEntries) {
      const onlyEntryCap = this.bytes + bytes <= this.maxBytes && this.entries.size >= this.maxEntries;
      const key = this.#evictCandidate(onlyEntryCap);
      if (key === undefined) break;
      this.bytes -= this.entries.get(key).bytes;
      this.entries.delete(key);
    }
    this.entries.set(snapshotId, { session, rows, metadata, pageLines, bytes, reader, paginated: false });
    this.bytes += bytes;
    return this.page(session, snapshotId, 0);
  }

  markReader(session, snapshotId) {
    const target = this.entries.get(snapshotId);
    if (!target || target.session !== session) return false;
    for (const entry of this.entries.values()) {
      if (entry.session === session) entry.reader = false;
    }
    target.reader = true;
    this.entries.delete(snapshotId);
    this.entries.set(snapshotId, target);
    return true;
  }

  page(session, snapshotId, before) {
    const entry = this.entries.get(snapshotId);
    if (!entry || entry.session !== session) return null;
    const offset = Math.min(rowsLength(entry.rows), Math.max(0, Math.floor(Number(before) || 0)));
    if (offset > 0) entry.paginated = true;
    // LRU: ongoing reads survive background cache refreshes.
    this.entries.delete(snapshotId);
    this.entries.set(snapshotId, entry);
    const { rows, metadata, pageLines } = entry;
    const end = rows.length - offset;
    const start = Math.max(0, end - pageLines);
    return { ...metadata, snapshotId, content: rows.slice(start, end).map(row => row + "\n").join(""),
      lines: end - start, before: offset, nextBefore: start > 0 ? rows.length - start : null,
      hasEarlier: start > 0, totalLines: rows.length };
  }
}

function rowsLength(rows) {
  return rows.length;
}
