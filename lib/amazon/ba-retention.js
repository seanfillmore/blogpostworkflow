// lib/amazon/ba-retention.js
//
// Disk policy for the weekly Brand Analytics search-terms dump on a 24 GB server.
// The report is ~4.7 GB of JSON (and growing); it is stored gzipped (~1 GB). Only the
// newest COMPLETE dump is ever read (lib/keyword-index/dump-readers.js), so one is
// kept, plus the new one while it is being written.
//
// History, because the first fix was not enough:
//   2026-07-05  unpruned dumps filled the disk; cron stopped for 4 days. Fix (PR #300):
//               keep 2, prune AFTER a write.
//   2026-11-08  with 2 kept, the next write needed room for a THIRD 3.4 GB file before
//               it could prune. It filled the disk at 15:52 UTC, the dump was left
//               truncated mid-record (and, being newest, would have been read), and the
//               rest of the day's pipeline, the Reels post and the digest all failed.
// So now: prune to one complete dump BEFORE downloading, refuse to download without
// room, write to `.partial` and rename only when complete, then keep just the new one.
//   2026-12-13  the plain dump had grown from 3.4 to 4.7 GB, so old + new + reserve
//               needed 7.0 GB free and the guard (correctly) refused the download three
//               Sundays running; the keyword index read a dump three weeks old. The
//               report compresses about 5:1, so it is now written as `.json.gz`
//               (gzipToFile) and read back through gunzip. A plain `.json` dump from
//               before the change is still listed, read and pruned.

import { openSync, readSync, closeSync, statSync, readdirSync, statfsSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

export const KEEP = 1;
export const RESERVE_BYTES = 2 * 1024 ** 3; // never plan to leave less than 2 GB free
export const DEFAULT_DUMP_BYTES = 1.5 * 1024 ** 3; // gzipped estimate when no previous dump exists
export const PARTIAL_SUFFIX = '.partial';
export const GZ_SUFFIX = '.gz';
// Measured on the 2026-12-06 dump: gzip -6 gives 0.18 to 0.21 of the plain size. 0.3 is
// the planning figure for the one run whose predecessor is still a plain file.
export const PLAIN_TO_GZ_RATIO = 0.3;

/** A complete dump ends with "]}" (the dataByDepartmentAndSearchTerm array and the object). */
export function isCompleteTail(tail) {
  return /\]\s*\}\s*$/.test(String(tail || ''));
}

export function readTail(path, bytes = 64) {
  const size = statSync(path).size;
  if (!size) return '';
  const fd = openSync(path, 'r');
  try {
    const len = Math.min(bytes, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/** True when the file starts with the gzip magic bytes and is longer than an empty gzip. */
function hasGzipHeader(path) {
  if (statSync(path).size <= 20) return false;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(2);
    readSync(fd, buf, 0, 2, 0);
    return buf[0] === 0x1f && buf[1] === 0x8b;
  } finally { closeSync(fd); }
}

/**
 * Is the dump at `path` (final name, never a .partial) complete?
 *   plain .json  its last bytes are "]}".
 *   .json.gz     gzipToFile only reports `complete` after seeing "]}" at the end of the
 *                uncompressed stream, and the writer renames .partial to the final name
 *                only then, so the final name IS the completeness record. This still
 *                rejects an empty or non-gzip file; a .gz damaged later fails loudly in
 *                parseBaReport (gunzip CRC) instead of yielding a partial keyword set.
 */
export function isCompleteDumpFile(path) {
  if (path.endsWith(PARTIAL_SUFFIX)) return false;
  return path.endsWith(GZ_SUFFIX) ? hasGzipHeader(path) : isCompleteTail(readTail(path));
}

/** Every BA dump for an env (plain or .gz, and any leftover .partial), newest first, with completeness. */
export function listDumps(dir, env) {
  const base = `-brand-analytics-${env}.json`;
  const names = [base, base + GZ_SUFFIX];
  return readdirSync(dir)
    .filter((f) => names.some((n) => f.endsWith(n) || f.endsWith(n + PARTIAL_SUFFIX)))
    .map((f) => {
      const path = join(dir, f);
      const st = statSync(path);
      const partial = f.endsWith(PARTIAL_SUFFIX);
      const gz = (partial ? f.slice(0, -PARTIAL_SUFFIX.length) : f).endsWith(GZ_SUFFIX);
      return { f, path, mtime: st.mtimeMs, size: st.size, partial, gz, complete: !partial && isCompleteDumpFile(path) };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/**
 * Gzip a stream of the report's uncompressed bytes to `outPath`. Resolves with the
 * uncompressed byte count and whether the stream ended with "]}" (a whole report).
 * The caller writes to a .partial path and renames only when `complete` is true.
 */
export async function gzipToFile(source, outPath) {
  let uncompressedBytes = 0;
  let tail = Buffer.alloc(0);
  const watch = new Transform({
    transform(chunk, _enc, cb) {
      uncompressedBytes += chunk.length;
      tail = chunk.length >= 64 ? chunk.subarray(chunk.length - 64) : Buffer.concat([tail, chunk]).subarray(-64);
      cb(null, chunk);
    },
  });
  await pipeline(source, watch, createGzip(), createWriteStream(outPath));
  return { uncompressedBytes, complete: isCompleteTail(tail.toString('utf8')) };
}

/** Which files to delete: everything except the newest `keep` complete dumps. */
export function planPrune(dumps, { keep = KEEP } = {}) {
  const kept = dumps.filter((d) => d.complete).slice(0, keep).map((d) => d.f);
  return { keep: kept, remove: dumps.filter((d) => !kept.includes(d.f)).map((d) => d.f) };
}

/**
 * Bytes a new (gzipped) download needs free: the last complete dump's gzipped size plus
 * 15%, plus the reserve. A plain predecessor is scaled by PLAIN_TO_GZ_RATIO.
 */
export function requiredFreeBytes(dumps) {
  const last = dumps.find((d) => d.complete);
  const expected = !last ? DEFAULT_DUMP_BYTES : last.gz ? last.size : last.size * PLAIN_TO_GZ_RATIO;
  return Math.round(expected * 1.15) + RESERVE_BYTES;
}

export function freeBytes(path = '/') {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}
