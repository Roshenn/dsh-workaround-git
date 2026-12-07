/**
 * Periodic full sync: the 完全同步 job on a host-side timer.
 *
 * Why the timer lives on the host and not in the panel: the user's stated
 * problem is "I only remember to click every so often" — a timer inside the
 * page stops the moment the panel is closed, which is exactly when it is
 * needed. This module therefore never touches the web server, the DOM or a
 * browser; it reads `managed.json`, asks `autosync` to run, and reports back.
 *
 * Properties this file is built around:
 *
 *   1. **Remote first.** Every tick fetches every managed repository before it
 *      decides anything. Without that fetch "level with upstream" only means
 *      "level with the last fetch", so a clean repository could never notice an
 *      upstream commit and the tick answered `skipped-idle` forever — which is
 *      what "it does not run in the background" looked like (Q1, 2026-12).
 *   2. **One implementation.** An automatic run enters through the same
 *      `startAutosync` the button uses. A click that lands mid-run joins that
 *      job instead of starting a second pipeline over the same repositories.
 *      The tick already fetched, so it passes `skipFetch` and the pipeline does
 *      not pay for the network a second time.
 *   3. **Deadline, not delay.** `nextRunAt` is absolute and persisted; `start()`
 *      catches up when that deadline passed while the process was down, and a
 *      one-minute heartbeat re-arms a timer that a suspended / throttled event
 *      loop never fired. A run that outlives its interval still cannot queue a
 *      second run: the next timer is armed only after the previous one finishes,
 *      and a `tick()` while one is in flight is refused.
 *   4. **No unattended noise, no silent suicide.** An idle workspace records
 *      `skipped-idle` and starts nothing. Repeated *pipeline* failures back the
 *      interval off (×4, capped) instead of writing `enabled: false`: a network
 *      blip or a model outage must not switch a feature the user turned on off
 *      behind their back. Fetch failures are transient and are not counted at
 *      all — the next tick simply fetches again.
 *
 * The timer is `unref`ed: a scheduled run must never be the reason a process
 * cannot exit (that also keeps `node --test` from hanging).
 */
import { mapLimit, repoStatus } from './git.mjs';
import { normalizeAutoSync } from './store.mjs';
import { noteRemoteFetch } from './autosync.mjs';

/** Consecutive failing ticks after which the interval backs off instead of running every tick. */
export const FAILURE_LIMIT = 3;

/** Upper bound of the backed-off interval. */
export const BACKOFF_MAX_MINUTES = 240;

/** Delay used when a persisted deadline already passed: let the host settle first. */
export const CATCH_UP_DELAY_MS = 2_000;

/** How often the wall clock is checked, so a throttled timeout cannot stall the schedule. */
export const HEARTBEAT_MS = 60_000;

/** Repository probes per tick, matching the panel's card-scan concurrency. */
export const PROBE_CONCURRENCY = 8;

const MINUTE_MS = 60_000;

/** `lastRun.outcome` values. The panel renders one line per outcome. */
export const OUTCOMES = Object.freeze({
  ran: 'ran',
  idle: 'skipped-idle',
  empty: 'no-repos',
  disabled: 'disabled',
  busy: 'busy',
  error: 'error',
  stopped: 'stopped',
});

/**
 * Rows that mean "this repository did not get synced, and trying again on the
 * timer is the only way it will". `no-message` is a model failure and
 * `status-failed` is an unreadable repository; both are reported as `skipped`
 * by the pipeline, so they have to be counted here or a broken model would
 * retry every interval forever without ever backing off.
 */
function failingRows(job) {
  const rows = Array.isArray(job?.rows) ? job.rows : [];
  return rows.filter((row) => row.state === 'failed' || row.action === 'no-message' || row.action === 'status-failed').length;
}

function stamp(entry) {
  return {
    at: entry.at,
    outcome: entry.outcome,
    jobId: entry.jobId ?? null,
    total: entry.total ?? 0,
    okCount: entry.okCount ?? 0,
    skippedCount: entry.skippedCount ?? 0,
    failedCount: entry.failedCount ?? 0,
    fetchFailed: entry.fetchFailed ?? 0,
    elapsedMs: entry.elapsedMs ?? 0,
    message: entry.message ?? '',
  };
}

/**
 * Repositories worth running the pipeline for, after the remote was fetched.
 *
 * A clean repository is level with its upstream: nothing to fetch, nothing to
 * draft, nothing to push. A repository mid-merge / mid-rebase is left out on
 * purpose — the pipeline would skip it anyway, and the conflict lane in the
 * panel is the only way out. A probe that throws counts as "worth running" so
 * the real error surfaces as a row instead of disappearing here.
 */
async function refsWithWork(refs) {
  const results = await mapLimit(refs, PROBE_CONCURRENCY, async (ref) => {
    try {
      const status = await repoStatus(ref.repoPath, { root: ref.workspacePath });
      if (!status.ok) return ref;
      if (status.sequencer !== null || (status.conflicted ?? 0) > 0) return null;
      const ahead = status.ahead ?? 0;
      const behind = status.behind ?? 0;
      return status.dirty === true || ahead > 0 || behind > 0 ? ref : null;
    } catch {
      return ref;
    }
  });
  return results.filter(Boolean);
}

/**
 * Build one scheduler instance.
 *
 * Every dependency is injected so the timer, the clock, the pipeline and the
 * durable store can be replaced in tests: `readSettings` (async), `resolveRefs`
 * (async), `fetchRemote` (async), `run` (async, resolves with a finished job
 * snapshot), `stateStore` (`{ read, write }`, both async).
 *
 * @returns {{start: () => Promise<object>, stop: () => void, reconfigure: () => Promise<object>, tick: (reason?: string) => Promise<object>, state: () => object}}
 */
export function createSchedule({
  readSettings,
  resolveRefs,
  fetchRemote = null,
  run,
  stateStore = null,
  clock = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  setHeartbeat = (fn, ms) => setInterval(fn, ms),
  clearHeartbeat = (id) => clearInterval(id),
  logger = null,
} = {}) {
  let settings = normalizeAutoSync();
  let timer = null;
  let heartbeat = null;
  let lastRun = null;
  let nextRunAt = null;
  let failures = 0;
  /** Why the next run is later than the interval (backoff). Shown by the panel. */
  let warning = null;
  let running = false;
  let stopped = false;

  function disarm() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function stopHeartbeat() {
    if (heartbeat !== null) {
      clearHeartbeat(heartbeat);
      heartbeat = null;
    }
  }

  /**
   * Arm (or re-arm) the next tick. `delayMs` lets a tick push the run out after
   * repeated failures; `null` means the configured interval.
   */
  function arm(delayMs = null) {
    disarm();
    if (stopped || !settings.enabled) {
      nextRunAt = null;
      stopHeartbeat();
      return;
    }
    const wait = Math.max(0, Math.ceil(delayMs ?? settings.minutes * MINUTE_MS));
    nextRunAt = clock() + wait;
    timer = setTimer(() => {
      timer = null;
      // The returned promise is ignored by a real timer and awaited by the
      // test double, so a case can assert the tick really finished.
      return tick('timer');
    }, wait);
    // A pending run must not keep a process alive on its own.
    if (timer && typeof timer.unref === 'function') timer.unref();
    startHeartbeat();
  }

  function startHeartbeat() {
    stopHeartbeat();
    if (stopped || !settings.enabled) return;
    heartbeat = setHeartbeat(() => { void beat(); }, HEARTBEAT_MS);
    if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
  }

  /**
   * Wall-clock check: a long `setTimeout` can be throttled (background window,
   * Windows power throttling) or skipped entirely (sleep) and in the worst case
   * never fires. If the deadline passed, replace the stale timer and run now.
   */
  async function beat() {
    if (stopped || running || !settings.enabled) return;
    if (nextRunAt === null) {
      arm();
      return;
    }
    if (clock() < nextRunAt) return;
    if (timer !== null) disarm();
    await tick('heartbeat');
  }

  function record(entry) {
    lastRun = stamp(entry);
    return lastRun;
  }

  function persist() {
    if (typeof stateStore?.write !== 'function') return Promise.resolve();
    return stateStore.write({ lastRun, nextRunAt, failures, warning }).catch((error) => {
      logger?.warn?.(`[workaround-git] periodic sync state could not be saved: ${error?.message ?? error}`);
    });
  }

  /**
   * Push the next run out after repeated failures and keep the reason visible.
   * Returns the delay for `arm`, or `null` for the configured interval.
   */
  function backoffDelay() {
    if (failures < FAILURE_LIMIT) {
      warning = null;
      return null;
    }
    const minutes = Math.min(settings.minutes * 4, BACKOFF_MAX_MINUTES);
    warning = `连续 ${failures} 次自动同步失败，已退避到每 ${minutes} 分钟再试`;
    return minutes * MINUTE_MS;
  }

  async function tick(reason = 'manual') {
    if (stopped) return record({ at: clock(), outcome: OUTCOMES.stopped, message: '定时器已停止' });
    if (running) return record({ at: clock(), outcome: OUTCOMES.busy, message: '上一次同步还在进行' });

    running = true;
    const at = clock();
    let nextDelay = null;
    try {
      // Read the setting every tick: the panel may have changed it, or another
      // process may have written managed.json while this timer was armed.
      settings = normalizeAutoSync(await readSettings?.());

      if (!settings.enabled) {
        return record({ at, outcome: OUTCOMES.disabled, message: '周期同步已关闭' });
      }

      const refs = await resolveRefs?.() ?? [];
      if (refs.length === 0) {
        failures = 0;
        warning = null;
        return record({ at, outcome: OUTCOMES.empty, message: '没有托管的仓库' });
      }

      // Remote first. Without it, "level with upstream" only means "level with
      // the last fetch", so a clean repository can never notice an upstream
      // commit: the tick would answer `skipped-idle` forever while the remote
      // moved on. This is the whole point of a periodic sync.
      let fetchTotal = 0;
      let fetchFailed = 0;
      let fetchError = '';
      if (typeof fetchRemote === 'function') {
        const fetched = (await fetchRemote({ refs, reason })) ?? {};
        fetchTotal = Number.isInteger(fetched.total) ? fetched.total : refs.length;
        fetchFailed = Number.isInteger(fetched.failed) ? fetched.failed : 0;
        fetchError = typeof fetched.error === 'string' ? fetched.error : '';
        // Only a complete sweep may be reused by a later one-click sync; a
        // partial one leaves some refs stale.
        if (fetchFailed === 0) noteRemoteFetch();
      }
      const fetchNote = fetchFailed > 0 ? `${fetchFailed}/${fetchTotal} 个仓库拉取远端失败` : '';

      const pending = await refsWithWork(refs);
      if (pending.length === 0) {
        failures = 0;
        warning = null;
        return record({
          at,
          outcome: OUTCOMES.idle,
          total: refs.length,
          fetchFailed,
          message: fetchNote === '' ? '远端已检查：没有需要同步的仓库' : `远端已检查；${fetchNote}`,
        });
      }

      const job = await run({ refs: pending, source: 'auto', skipFetch: fetchFailed === 0 });
      const failed = failingRows(job);
      failures = failed > 0 ? failures + 1 : 0;
      const parts = [failed > 0 ? `${failed} 个仓库没有同步成功` : '全部成功'];
      if (fetchNote !== '') parts.push(fetchNote);
      if (fetchFailed > 0 && fetchError !== '') parts.push(fetchError);
      const last = record({
        at,
        outcome: OUTCOMES.ran,
        jobId: job?.id ?? null,
        total: job?.total ?? pending.length,
        okCount: job?.okCount ?? 0,
        skippedCount: job?.skippedCount ?? 0,
        failedCount: job?.failedCount ?? 0,
        fetchFailed,
        elapsedMs: job?.elapsedMs ?? 0,
        message: parts.join('；'),
      });
      nextDelay = backoffDelay();
      logger?.info?.(`[workaround-git] periodic sync (${reason}) finished: ${last.message}`);
      return last;
    } catch (error) {
      failures += 1;
      const last = record({
        at,
        outcome: OUTCOMES.error,
        message: error?.message ?? String(error),
      });
      nextDelay = backoffDelay();
      logger?.warn?.(`[workaround-git] periodic sync (${reason}) failed: ${last.message}`);
      return last;
    } finally {
      running = false;
      // Re-arm from completion, not from the previous deadline: a run that
      // outlives its interval must not fire again immediately.
      arm(nextDelay);
      await persist();
    }
  }

  /** Delay until the next tick, honouring a persisted (possibly overdue) deadline. */
  function deadlineDelay(stored) {
    const interval = settings.minutes * MINUTE_MS;
    if (!settings.enabled) return null;
    const next = stored?.nextRunAt;
    if (typeof next !== 'number' || !Number.isFinite(next)) return interval;
    const remaining = next - clock();
    if (remaining <= 0) return CATCH_UP_DELAY_MS;
    // Do not inherit a deadline further out than the schedule allows: a stale
    // file must not park the timer for hours. Backoff deadlines are the one
    // intentional exception.
    const cap = failures >= FAILURE_LIMIT ? Math.max(interval, BACKOFF_MAX_MINUTES * MINUTE_MS) : interval;
    return Math.min(remaining, cap);
  }

  async function start() {
    stopped = false;
    try {
      settings = normalizeAutoSync(await readSettings?.());
    } catch (error) {
      logger?.warn?.(`[workaround-git] periodic sync could not read its setting: ${error?.message ?? error}`);
      settings = normalizeAutoSync();
    }

    let stored = null;
    try {
      stored = await stateStore?.read?.() ?? null;
    } catch (error) {
      logger?.warn?.(`[workaround-git] periodic sync state could not be read: ${error?.message ?? error}`);
    }
    if (stored !== null) {
      if (lastRun === null) lastRun = stored.lastRun ?? null;
      failures = Number.isInteger(stored.failures) ? stored.failures : 0;
      warning = typeof stored.warning === 'string' ? stored.warning : null;
    }

    arm(deadlineDelay(stored));
    if (settings.enabled) await persist();
    return state();
  }

  function stop() {
    stopped = true;
    disarm();
    stopHeartbeat();
    nextRunAt = null;
  }

  /** Apply a setting change without waiting for the next tick. */
  async function reconfigure() {
    if (stopped) return state();
    failures = 0;
    warning = null;
    try {
      settings = normalizeAutoSync(await readSettings?.());
    } catch {
      settings = normalizeAutoSync();
    }
    arm();
    await persist();
    return state();
  }

  function state() {
    return {
      enabled: settings.enabled,
      minutes: settings.minutes,
      lastRun,
      nextRunAt,
      // Kept under its historical name: the panel renders this line as the
      // warning next to the switch, whether it is a backoff or a manual stop.
      pausedReason: warning,
      failures,
      running,
    };
  }

  return { start, stop, reconfigure, tick, state };
}
