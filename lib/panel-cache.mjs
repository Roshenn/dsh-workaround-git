/**
 * The panel's entry read, cached.
 *
 * `GET /api/state` is the whole cost of opening the panel: on this Windows
 * machine it is 1.5–2.0 s and 73–91 `git` processes for 13 cards, and the panel
 * asked for it on entry, after the remote check, on every 10 s poll and on
 * focus. The client already paints the last snapshot while it waits, but a
 * fresh page load has nothing to paint and every poll still pays the read.
 *
 * This cache is stale-while-revalidate, not a TTL cache:
 *
 *   - fresh (age ≤ `ttlMs`): answer from memory, no `git` at all;
 *   - stale: answer with what we have and refresh once in the background — the
 *     caller never waits for a refresh it did not ask for;
 *   - `wait: true` (the 刷新 button, after a fetch, after a batch): wait for the
 *     refresh, because those callers are about to look at the result;
 *   - `force: true` (`?refresh=1`): ignore both memory and disk, then wait;
 *   - `since` (`?since=<generatedAt>`): the poll path. When the cache is fresh
 *     and its timestamp equals what the caller already has, the answer is
 *     `{ unchanged: true }` — one small response, zero renders.
 *
 * Two more properties the panel depends on:
 *
 *   1. **One refresh at a time.** Overlapping requests join the in-flight read
 *      instead of starting a second scan over the same repositories.
 *   2. **The last snapshot survives a host restart.** It is written to
 *      `$DSH_HOME/workaround-git/panel-state.json` after every successful read,
 *      so the first open after a restart paints the previous state immediately
 *      and then revalidates. The file is keyed by the managed selection: a
 *      changed selection is a cache miss, never a stale card for a workspace
 *      the user removed.
 *
 * Losing the file is harmless (rebuild); a read-only home directory only costs
 * the restart head start, so persistence failures are logged, not thrown.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { storeDir } from './store.mjs';

export const PANEL_STATE_FILE = 'panel-state.json';

/** How long a read is considered current. Longer than one poll keeps polls free. */
export const STATE_TTL_MS = 10_000;

/** Disk format version; an unknown version is ignored like a corrupt file. */
export const PANEL_STATE_VERSION = 1;

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Build one cache.
 *
 * @param {{file?: string, ttlMs?: number, clock?: () => number, logger?: object}} [options]
 * @returns {{read: (request: object) => Promise<object>, invalidate: () => void, peek: () => object|null}}
 */
export function createPanelCache({
  file = null,
  ttlMs = STATE_TTL_MS,
  clock = () => Date.now(),
  logger = null,
} = {}) {
  // Resolved lazily: the handler is usually constructed before the host sets
  // `DSH_HOME` (tests and the smoke set it at start-up), and the file must land
  // in the same home the read/write helpers use at request time.
  let resolvedFile = file;

  function filePath() {
    if (resolvedFile === null) resolvedFile = join(storeDir(), PANEL_STATE_FILE);
    return resolvedFile;
  }

  /** `{ key, data, generatedAt }` — `data` is the `workspaces` array only. */
  let entry = null;
  /** `{ promise }` of the read in flight, or null. */
  let inflight = null;
  /** Bumped by `invalidate()`; a refresh that started earlier must not adopt. */
  let generation = 0;
  let hydrated = false;

  async function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = JSON.parse(await readFile(filePath(), 'utf8'));
      if (raw?.version !== PANEL_STATE_VERSION) return;
      if (typeof raw.key !== 'string' || !Array.isArray(raw.data)) return;
      const generatedAt = finiteOrNull(raw.generatedAt);
      if (generatedAt === null) return;
      entry = { key: raw.key, data: raw.data, generatedAt };
    } catch {
      // Missing, unreadable or corrupt: the next read rebuilds it.
    }
  }

  function age() {
    return entry === null ? Number.POSITIVE_INFINITY : clock() - entry.generatedAt;
  }

  function stale() {
    return age() > ttlMs;
  }

  function persist() {
    if (entry === null) return Promise.resolve();
    const snapshot = {
      version: PANEL_STATE_VERSION,
      key: entry.key,
      generatedAt: entry.generatedAt,
      data: entry.data,
    };
    const target = filePath();
    const dir = dirname(target);
    const tmp = join(dir, `.${PANEL_STATE_FILE}.${process.pid}.tmp`);
    return mkdir(dir, { recursive: true })
      .then(() => writeFile(tmp, `${JSON.stringify(snapshot)}\n`, 'utf8'))
      .then(() => rename(tmp, target))
      .catch((error) => {
        logger?.warn?.(`[workaround-git] panel state cache could not be saved: ${error?.message ?? error}`);
      });
  }

  /**
   * Start (or join) one refresh. The returned promise resolves with the entry
   * the refresh produced — or with `null` when its generation was invalidated
   * while it ran, in which case the caller must read again.
   */
  function startRefresh(key, loader) {
    if (inflight !== null) return inflight.promise;
    const startedGeneration = generation;
    const promise = (async () => {
      try {
        const data = await loader();
        if (startedGeneration !== generation) return null;
        entry = { key, data, generatedAt: clock() };
        void persist();
        return entry;
      } finally {
        if (inflight !== null && inflight.promise === promise) inflight = null;
      }
    })();
    inflight = { promise, key };
    // The background path must never surface an unhandled rejection; the
    // awaited path still rejects to its caller through `promise`.
    promise.catch(() => {});
    return promise;
  }

  function outcome(source, isStale, unchanged = false) {
    return {
      data: source === null ? null : source.data,
      generatedAt: source === null ? null : source.generatedAt,
      stale: isStale,
      refreshing: inflight !== null,
      unchanged,
    };
  }

  /**
   * Answer one `/api/state` read.
   *
   * `attempt` only guards the rare "invalidated while waiting" case: a refresh
   * whose generation no longer matches returns null and the read starts over.
   */
  async function read({ key, loader, since, wait = false, force = false } = {}, attempt = 0) {
    await hydrate();

    // Joining a refresh that belongs to another selection would answer with the
    // wrong cards; wait for it, then read again for this key.
    if (inflight !== null && inflight.key !== key && attempt < 2) {
      await inflight.promise;
      return read({ key, loader, since, wait, force }, attempt + 1);
    }

    const matches = entry !== null && entry.key === key;
    const mustRefresh = force || entry === null || !matches;

    if (mustRefresh) {
      const refreshed = await startRefresh(key, loader);
      if (refreshed === null && attempt < 2) return read({ key, loader, since, wait, force }, attempt + 1);
      return outcome(refreshed, refreshed === null ? false : stale());
    }

    if (typeof since === 'number' && Number.isFinite(since) && !stale() && entry.generatedAt === since) {
      return outcome(entry, false, true);
    }

    if (wait && stale()) {
      const refreshed = await startRefresh(key, loader);
      if (refreshed === null && attempt < 2) return read({ key, loader, since, wait, force }, attempt + 1);
      return outcome(refreshed ?? entry, stale());
    }

    if (stale() && inflight === null) void startRefresh(key, loader);
    return outcome(entry, stale());
  }

  /** Drop the cached read; the next request refreshes. */
  function invalidate() {
    generation += 1;
    entry = null;
    // An in-flight refresh belongs to the old generation and must not be joined
    // by a caller that needs post-mutation data. It still finishes and writes
    // nothing (its generation no longer matches).
    inflight = null;
  }

  /** Current entry, for tests and diagnostics. */
  function peek() {
    return entry;
  }

  return { read, invalidate, peek };
}
