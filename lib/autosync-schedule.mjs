/**
 * Periodic full sync: the 完全同步 job on a host-side timer.
 *
 * Why the timer lives on the host and not in the panel: the user's stated
 * problem is "I only remember to click every so often" — a timer inside the
 * page stops the moment the panel is closed, which is exactly when it is
 * needed. This module therefore never touches the web server, the DOM or a
 * browser; it reads `managed.json`, asks `autosync` to run, and reports back.
 *
 * Three properties this file is built around:
 *
 *   1. **One implementation.** An automatic run enters through the same
 *      `startAutosync` the button uses. A click that lands mid-run joins that
 *      job instead of starting a second pipeline over the same repositories.
 *   2. **Overrun protection.** The next timer is armed only after a run
 *      finishes, so a workspace that takes longer than the interval cannot
 *      queue two runs. A manual `tick()` while one is in flight is refused too.
 *   3. **No unattended noise.** A tick first probes the repositories and does
 *      nothing at all when every one of them is clean and level with its
 *      upstream: no fetch, no model call, no commit. Repeated failures (three
 *      ticks) switch the schedule off and record why, instead of repainting the
 *      same error every few minutes for the rest of the day.
 *
 * The timer is `unref`ed: a scheduled run must never be the reason a process
 * cannot exit (that also keeps `node --test` from hanging).
 */
import { mapLimit, repoStatus } from './git.mjs';
import { normalizeAutoSync } from './store.mjs';

/** Consecutive failing ticks after which the schedule switches itself off. */
export const FAILURE_LIMIT = 3;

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
 * retry every interval forever without ever tripping the limit.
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
    elapsedMs: entry.elapsedMs ?? 0,
    message: entry.message ?? '',
  };
}

/**
 * Repositories worth running the pipeline for.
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
 * Every dependency is injected so the timer, the clock and the pipeline can be
 * replaced in tests: `readSettings` (async), `saveSettings` (async),
 * `resolveRefs` (async), `run` (async, resolves with a finished job snapshot).
 *
 * @returns {{start: () => Promise<object>, stop: () => void, reconfigure: () => Promise<object>, tick: (reason?: string) => Promise<object>, state: () => object}}
 */
export function createSchedule({
  readSettings,
  saveSettings,
  resolveRefs,
  run,
  clock = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  logger = null,
} = {}) {
  let settings = normalizeAutoSync();
  let timer = null;
  let lastRun = null;
  let nextRunAt = null;
  let failures = 0;
  let pausedReason = null;
  let running = false;
  let stopped = false;

  function disarm() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  /** Arm (or re-arm) the next tick from *now*: fixed delay, never a backlog. */
  function arm() {
    disarm();
    if (stopped || !settings.enabled) {
      nextRunAt = null;
      return;
    }
    nextRunAt = clock() + settings.minutes * MINUTE_MS;
    timer = setTimer(() => tick('timer'), settings.minutes * MINUTE_MS);
    // A pending run must not keep a process alive on its own.
    if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref();
  }

  function record(entry) {
    lastRun = stamp(entry);
    return lastRun;
  }

  /**
   * Switch the schedule off after repeated failures and persist that decision,
   * so the panel shows the same state the timer is in. A failure to persist is
   * logged, not fatal: this instance still stops scheduling.
   */
  async function pause(reason) {
    settings = { ...settings, enabled: false };
    pausedReason = reason;
    nextRunAt = null;
    disarm();
    try {
      await saveSettings?.(settings);
    } catch (error) {
      logger?.warn?.(`[workaround-git] periodic sync could not be paused on disk: ${error?.message ?? error}`);
    }
  }

  async function tick(reason = 'manual') {
    if (stopped) return record({ at: clock(), outcome: OUTCOMES.stopped, message: '定时器已停止' });
    if (running) return record({ at: clock(), outcome: OUTCOMES.busy, message: '上一次同步还在进行' });

    running = true;
    const at = clock();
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
        return record({ at, outcome: OUTCOMES.empty, message: '没有托管的仓库' });
      }

      const pending = await refsWithWork(refs);
      if (pending.length === 0) {
        failures = 0;
        return record({ at, outcome: OUTCOMES.idle, total: refs.length, message: '全部仓库干净且与远端一致' });
      }

      const job = await run({ refs: pending, source: 'auto' });
      const failed = failingRows(job);
      failures = failed > 0 ? failures + 1 : 0;
      const last = record({
        at,
        outcome: OUTCOMES.ran,
        jobId: job?.id ?? null,
        total: job?.total ?? pending.length,
        okCount: job?.okCount ?? 0,
        skippedCount: job?.skippedCount ?? 0,
        failedCount: job?.failedCount ?? 0,
        elapsedMs: job?.elapsedMs ?? 0,
        message: failed > 0 ? `${failed} 个仓库没有同步成功` : '全部成功',
      });
      if (failures >= FAILURE_LIMIT) {
        await pause(`连续 ${FAILURE_LIMIT} 次自动同步失败，已自动关闭（最近一次：${last.message}）`);
      }
      logger?.info?.(`[workaround-git] periodic sync (${reason}) finished: ${last.message}`);
      return last;
    } catch (error) {
      failures += 1;
      const last = record({
        at,
        outcome: OUTCOMES.error,
        message: error?.message ?? String(error),
      });
      if (failures >= FAILURE_LIMIT) {
        await pause(`连续 ${FAILURE_LIMIT} 次自动同步失败，已自动关闭（最近一次：${last.message}）`);
      }
      logger?.warn?.(`[workaround-git] periodic sync (${reason}) failed: ${last.message}`);
      return last;
    } finally {
      running = false;
      // Re-arm from completion, not from the previous deadline: a run that
      // outlives its interval must not fire again immediately.
      arm();
    }
  }

  async function start() {
    stopped = false;
    try {
      settings = normalizeAutoSync(await readSettings?.());
    } catch (error) {
      logger?.warn?.(`[workaround-git] periodic sync could not read its setting: ${error?.message ?? error}`);
      settings = normalizeAutoSync();
    }
    if (settings.enabled) pausedReason = null;
    arm();
    return state();
  }

  function stop() {
    stopped = true;
    disarm();
    nextRunAt = null;
  }

  /** Apply a setting change without waiting for the next tick. */
  async function reconfigure() {
    if (stopped) return state();
    failures = 0;
    pausedReason = null;
    try {
      settings = normalizeAutoSync(await readSettings?.());
    } catch {
      settings = normalizeAutoSync();
    }
    arm();
    return state();
  }

  function state() {
    return {
      enabled: settings.enabled,
      minutes: settings.minutes,
      lastRun,
      nextRunAt,
      pausedReason,
      failures,
      running,
    };
  }

  return { start, stop, reconfigure, tick, state };
}
