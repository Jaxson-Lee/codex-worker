"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

function parseTimelineEntry(line) {
  try {
    const entry = JSON.parse(line);
    if (typeof entry?.kind === "string" && entry.kind) return entry;
  } catch {} // Skip malformed complete records.
}

function formatTimelineLine(entry) {
  const time = new Date(entry.ts).toTimeString().slice(0, 8);
  return `#${entry.seq} [${time}] ${entry.kind}: ${entry.summary}`;
}

// Advance only through complete lines, including when a UTF-8 character spans two reads.
async function readTimelineIncremental(dir, offset, consume) {
  let file;
  try {
    file = await fs.open(path.join(dir, "timeline.jsonl"), "r");
    const { size } = await file.stat();
    let position = offset == null ? Math.max(0, size - 65536) : offset > size ? 0 : offset;
    let pending = Buffer.alloc(0);
    while (position < size) {
      const chunk = Buffer.alloc(Math.min(65536, size - position));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (let end; (end = data.indexOf(10, start)) >= 0; start = end + 1) {
        const entry = parseTimelineEntry(data.toString("utf8", start, end));
        if (entry?.kind) consume(entry);
      }
      pending = data.subarray(start);
    }
    return position - pending.length;
  } catch {
    return offset;
  } finally {
    await file?.close().catch(() => {});
  }
}


async function readTimelineAll(dir) {
  const entries = [];
  await readTimelineIncremental(dir, 0, entry => entries.push(entry));
  return entries;
}

module.exports = { readTimelineIncremental, readTimelineAll, parseTimelineEntry, formatTimelineLine };
