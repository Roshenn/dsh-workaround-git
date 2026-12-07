/**
 * Durable bookkeeping for the periodic full sync.
 *
 * The scheduler used to keep `lastRun` and `nextRunAt` in memory only. Two
 * consequences the user actually saw:
 *
 *   1. After a host restart the panel said 「还没有跑过自动同步」 even though
 *      automatic runs had happened, so a schedule that is working looked broken.
 *   2. A deadline that passes while the process is down (restart, short exit)
 *      was forgotten: the next run started counting a full interval from the
 *      new start, which reads as "it never ran in the background".
 *
 * This file is deliberately separate from `managed.json`:
 *
 *   - `managed.json` holds the user's decisions (workspaces, hidden cards, the
 *     periodic-sync switch) and stays schema v3; the picker rewrites it.
 *   - this file is scheduler bookkeeping. Losing it only means "no catch-up on
 *     the next start", never a lost setting, and a corrupt file must never take
 *     the timer down.
 *
 * Writes are atomic (temp file + rename) and best-effort: a read-only home
 * directory is logged by the caller, not thrown at the request that triggered
 * it.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { storeDir } from './store.mjs';

export const SCHEDULE_FILE = 'autosync-state.json';

/** What a missing / unreadable file reads as. */
export const EMPTY_SCHEDULE_STATE = Object.freeze({
  lastRun: null,
  nextRunAt: null,
  failures: 0,
  warning: null,
});

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** One stored run stamp, or null. Unknown fields are dropped, not trusted. */
export function normalizeRun(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const at = finiteOrNull(value.at);
  const outcome = stringOrNull(value.outcome);
  if (at === null || outcome === null) return null;
  return {
    at,
    outcome,
    jobId: stringOrNull(value.jobId),
    total: finiteOrNull(value.total) ?? 0,
    okCount: finiteOrNull(value.okCount) ?? 0,
    skippedCount: finiteOrNull(value.skippedCount) ?? 0,
    failedCount: finiteOrNull(value.failedCount) ?? 0,
    fetchFailed: finiteOrNull(value.fetchFailed) ?? 0,
    elapsedMs: finiteOrNull(value.elapsedMs) ?? 0,
    message: stringOrNull(value.message) ?? '',
  };
}

/** Coerce whatever is on disk into the one shape the scheduler reads. */
export function normalizeScheduleState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_SCHEDULE_STATE };
  return {
    lastRun: normalizeRun(raw.lastRun),
    nextRunAt: finiteOrNull(raw.nextRunAt),
    failures: Math.max(0, Math.trunc(finiteOrNull(raw.failures) ?? 0)),
    warning: stringOrNull(raw.warning),
  };
}

/**
 * Build one store over a JSON file.
 *
 * The value is cached in memory after the first read: the scheduler asks for it
 * on every start / reconfigure, and the file only changes through this instance
 * (a second DSH process is not a supported topology for one repo profile).
 *
 * @returns {{file: string, read: () => Promise<object>, write: (value: object) => Promise<object>, reset: () => void}}
 */
export function createScheduleState({ file = join(storeDir(), SCHEDULE_FILE) } = {}) {
  let cached = null;

  async function read() {
    if (cached !== null) return cached;
    try {
      cached = normalizeScheduleState(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      cached = { ...EMPTY_SCHEDULE_STATE };
    }
    return cached;
  }

  async function write(value) {
    const next = normalizeScheduleState(value);
    cached = next;
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${SCHEDULE_FILE}.${process.pid}.tmp`);
    await writeFile(tmp, `${JSON.stringify(next, null, 1)}\n`, 'utf8');
    await rename(tmp, file);
    return next;
  }

  function reset() {
    cached = null;
  }

  return { file, read, write, reset };
}
