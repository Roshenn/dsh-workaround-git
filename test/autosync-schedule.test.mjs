/**
 * Periodic full sync: remote-first ticks, deadline catch-up, backoff instead of
 * switching itself off, and state that survives a restart.
 *
 * Every case injects the clock, the timers, the pipeline, the remote fetch and
 * the durable store, so the schedule is exercised without waiting and without
 * touching a repository. The probe cases use a real fixture workspace because
 * "is there anything to do" is a question only real `git status` can answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKOFF_MAX_MINUTES,
  CATCH_UP_DELAY_MS,
  createSchedule,
  FAILURE_LIMIT,
  HEARTBEAT_MS,
  OUTCOMES,
} from '../lib/autosync-schedule.mjs';
import { normalizeScheduleState } from '../lib/autosync-state.mjs';
import { makeWorkspace } from './fixtures.mjs';

const ws = makeWorkspace();
test.after(() => ws.dispose());

/** setTimeout stand-in: one pending timer, fired explicitly, re-armed by code. */
function fakeTimers() {
  let pending = null;
  let seq = 0;
  const armed = [];
  return {
    set(fn, ms) {
      const timer = { id: ++seq, ms, fn };
      armed.push(ms);
      pending = timer;
      return timer;
    },
    clear(timer) {
      if (pending === timer) pending = null;
    },
    async fire() {
      const timer = pending;
      assert.ok(timer !== null, 'no timer was armed');
      pending = null;
      await timer.fn();
      return timer;
    },
    get pending() { return pending; },
    get armed() { return armed; },
  };
}

/** setInterval stand-in: one pending heartbeat, fired explicitly by the test. */
function fakeHeartbeat() {
  let pending = null;
  let seq = 0;
  const armed = [];
  return {
    set(fn, ms) {
      const handle = { id: ++seq, ms, fn };
      armed.push(ms);
      pending = handle;
      return handle;
    },
    clear(handle) {
      if (pending === handle) pending = null;
    },
    async fire() {
      const handle = pending;
      assert.ok(handle !== null, 'no heartbeat was armed');
      handle.fn();
      // The callback is fire-and-forget; give it one macrotask.
      await new Promise((resolvePromise) => setImmediate(resolvePromise));
      return handle;
    },
    /** Fire the beat and wait for the async tick it starts to reach `predicate`. */
    async fireUntil(predicate, { timeoutMs = 15_000 } = {}) {
      const handle = pending;
      assert.ok(handle !== null, 'no heartbeat was armed');
      handle.fn();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
        if (predicate()) return handle;
      }
      throw new Error('the heartbeat tick did not settle in time');
    },
    get pending() { return pending; },
    get armed() { return armed; },
  };
}

/** In-memory stand-in for `autosync-state.json`. */
function fakeStore(initial = null) {
  let value = initial === null ? null : normalizeScheduleState(initial);
  const writes = [];
  return {
    async read() {
      return value === null ? null : { ...value };
    },
    async write(next) {
      value = normalizeScheduleState(next);
      writes.push(value);
      return value;
    },
    get value() { return value; },
    writes,
  };
}

function okJob(rows = [{ state: 'done', action: 'synced' }]) {
  return {
    id: 'job-1',
    total: rows.length,
    okCount: rows.filter((row) => row.state === 'done').length,
    skippedCount: rows.filter((row) => row.state === 'skipped').length,
    failedCount: rows.filter((row) => row.state === 'failed').length,
    elapsedMs: 12,
    rows,
  };
}

/**
 * One scheduler with everything faked. `stored` is the *setting* file
 * (`managed.json`), `store` is the scheduler's own state file, and `order`
 * records whether the remote fetch really ran before the pipeline.
 */
function harness(overrides = {}) {
  const timers = fakeTimers();
  const heartbeat = fakeHeartbeat();
  const runs = [];
  const fetched = [];
  const order = [];
  const store = overrides.store ?? fakeStore();
  let now = NOW;
  const stored = { enabled: true, minutes: 15 };
  const base = {
    readSettings: async () => ({ ...stored }),
    resolveRefs: async () => [],
    fetchRemote: async (input) => {
      fetched.push(input);
      order.push('fetch');
      return { total: input.refs.length, failed: 0, error: '' };
    },
    run: async (input) => {
      runs.push(input);
      order.push('run');
      return okJob();
    },
    stateStore: store,
    clock: () => now,
    setTimer: timers.set,
    clearTimer: timers.clear,
    setHeartbeat: heartbeat.set,
    clearHeartbeat: heartbeat.clear,
  };
  const schedule = createSchedule({ ...base, ...overrides });
  return {
    schedule,
    timers,
    heartbeat,
    runs,
    fetched,
    order,
    store,
    stored,
    advance: (ms) => { now += ms; },
    now: () => now,
  };
}

const dirtyRef = () => ({ workspacePath: ws.root, repoPath: ws.paths.dirty });
const cleanRef = () => ({ workspacePath: ws.root, repoPath: ws.paths.app });

/** The clock every harness starts from, so a persisted deadline can be written out of band. */
const NOW = 1_700_000_000_000;

test('a disabled schedule arms no timer and runs nothing', async () => {
  const h = harness();
  h.stored.enabled = false;

  await h.schedule.start();
  assert.equal(h.timers.pending, null, 'no timer without an explicit opt-in');
  assert.equal(h.heartbeat.pending, null, 'no heartbeat without an explicit opt-in');

  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.disabled);
  assert.equal(h.runs.length, 0);
  assert.equal(h.fetched.length, 0, 'a disabled schedule does not touch the network');
  assert.equal(h.schedule.state().enabled, false);
});

test('an enabled schedule arms the chosen interval and runs the same job on the timer', async () => {
  const h = harness({ resolveRefs: async () => [dirtyRef()] });

  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 15 * 60_000);
  assert.equal(h.schedule.state().nextRunAt, h.now() + 15 * 60_000);
  assert.equal(h.heartbeat.pending.ms, HEARTBEAT_MS);

  await h.timers.fire();

  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0].source, 'auto', 'the timer is not a manual click');
  assert.deepEqual(h.runs[0].refs.map((ref) => ref.repoPath), [ws.paths.dirty], 'only the repository with work is sent');
  assert.equal(h.runs[0].skipFetch, true, 'the tick already fetched, so the pipeline must not fetch again');
  assert.deepEqual(h.order, ['fetch', 'run'], 'remote first, pipeline second');
  assert.equal(h.schedule.state().lastRun.outcome, OUTCOMES.ran);
  assert.equal(h.schedule.state().lastRun.okCount, 1);
  assert.equal(h.schedule.state().lastRun.jobId, 'job-1');
  assert.equal(h.timers.pending.ms, 15 * 60_000, 'the next run is armed after this one finished');
  assert.equal(h.store.value.lastRun.outcome, OUTCOMES.ran, 'the run stamp is persisted');
  assert.equal(h.store.value.nextRunAt, h.schedule.state().nextRunAt);
});

test('a clean workspace is fetched but costs no pipeline: remote changes become visible', async () => {
  const h = harness({ resolveRefs: async () => [cleanRef()] });

  await h.schedule.start();
  await h.timers.fire();

  const last = h.schedule.state().lastRun;
  assert.equal(last.outcome, OUTCOMES.idle);
  assert.equal(last.total, 1);
  assert.equal(h.fetched.length, 1, 'the tick fetched before deciding there is nothing to do');
  assert.equal(h.runs.length, 0, 'the pipeline never starts on an idle workspace');
  assert.match(last.message, /远端已检查/);
  assert.equal(h.store.value.lastRun.outcome, OUTCOMES.idle, 'the idle stamp is persisted too');
});

test('a repository that is behind after the fetch is handed to the pipeline', async () => {
  const h = harness({
    resolveRefs: async () => [cleanRef(), { workspacePath: ws.root, repoPath: ws.paths.behind }],
  });
  await h.schedule.start();
  await h.timers.fire();

  assert.equal(h.runs.length, 1);
  assert.deepEqual(h.runs[0].refs.map((ref) => ref.repoPath), [ws.paths.behind], 'a fetched-behind repository counts as work');
});

test('no managed repositories records why nothing ran, without a fetch', async () => {
  const h = harness({ resolveRefs: async () => [] });
  await h.schedule.start();
  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.empty);
  assert.equal(h.runs.length, 0);
  assert.equal(h.fetched.length, 0);
});

test('a failed fetch is transient: it is reported, never counted towards the backoff', async () => {
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    fetchRemote: async (input) => {
      h.fetched.push(input);
      return { total: 1, failed: 1, error: 'could not resolve host' };
    },
  });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT + 1; index += 1) await h.schedule.tick();

  const state = h.schedule.state();
  assert.equal(state.enabled, true, 'a network outage must not switch the schedule off');
  assert.equal(state.failures, 0, 'fetch failures are not pipeline failures');
  assert.equal(state.pausedReason, null, 'no backoff warning for a transient fetch failure');
  assert.equal(state.lastRun.fetchFailed, 1);
  assert.match(state.lastRun.message, /拉取远端失败/);
  assert.equal(h.runs.at(-1)?.skipFetch, false, 'a partial fetch must let the pipeline fetch for itself');
});

test(`${FAILURE_LIMIT} failing ticks back the interval off instead of switching the schedule off`, async () => {
  const failing = async () => okJob([{ state: 'failed', action: 'fetch-failed' }]);
  const h = harness({ resolveRefs: async () => [dirtyRef()], run: failing });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();

  const state = h.schedule.state();
  assert.equal(state.enabled, true, 'the user asked for this; it must not disable itself');
  assert.equal(state.failures, FAILURE_LIMIT);
  assert.match(state.pausedReason, /退避/);
  assert.equal(h.timers.pending.ms, Math.min(15 * 4, BACKOFF_MAX_MINUTES) * 60_000, 'the next run is pushed out');
  assert.equal(h.store.value.enabled, undefined, 'the scheduler never writes the setting file');
  assert.match(h.store.value.warning, /退避/);
  assert.equal(h.store.value.failures, FAILURE_LIMIT);

  // One more failure keeps the backoff and does not grow it without bound.
  await h.schedule.tick();
  assert.equal(h.timers.pending.ms, Math.min(15 * 4, BACKOFF_MAX_MINUTES) * 60_000);
});

test('a model outage (skipped rows, no failure rows) still trips the backoff', async () => {
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async () => okJob([{ state: 'skipped', action: 'no-message' }]),
  });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();

  assert.equal(h.schedule.state().enabled, true);
  assert.match(h.schedule.state().pausedReason, /退避/);
  assert.match(h.schedule.state().lastRun.message, /没有同步成功|1 个/);
});

test('a successful run resets the failure counter, the warning and the interval', async () => {
  let mode = 'fail';
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async () => (mode === 'fail'
      ? okJob([{ state: 'failed', action: 'push-failed' }])
      : okJob()),
  });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();
  assert.match(h.schedule.state().pausedReason, /退避/);

  mode = 'ok';
  await h.schedule.tick();

  const state = h.schedule.state();
  assert.equal(state.failures, 0);
  assert.equal(state.pausedReason, null);
  assert.equal(h.timers.pending.ms, 15 * 60_000, 'a success returns to the configured interval');
});

test('a manual tick while one is running is refused instead of overlapping', async () => {
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async (input) => { h.runs.push(input); await gate; return okJob(); },
  });

  await h.schedule.start();
  const first = h.schedule.tick();
  const second = await h.schedule.tick();
  assert.equal(second.outcome, OUTCOMES.busy);
  release();
  await first;
  assert.equal(h.runs.length, 1, 'the second tick never started a pipeline');
});

test('start() catches up when the persisted deadline already passed', async () => {
  const store = fakeStore({
    lastRun: { at: NOW - 20 * 60_000, outcome: OUTCOMES.ran, message: '全部成功' },
    nextRunAt: NOW - 5 * 60_000,
    failures: 0,
    warning: null,
  });
  const h = harness({ store, resolveRefs: async () => [dirtyRef()] });

  await h.schedule.start();
  assert.equal(h.timers.pending.ms, CATCH_UP_DELAY_MS, 'an overdue deadline runs almost at once');
  assert.equal(h.schedule.state().lastRun?.outcome, OUTCOMES.ran, 'the last run survives the restart');

  await h.timers.fire();
  assert.equal(h.runs.length, 1, 'the catch-up tick really ran the pipeline');
});

test('start() honours a persisted deadline that is still in the future', async () => {
  const store = fakeStore({ lastRun: null, nextRunAt: NOW + 4 * 60_000, failures: 0, warning: null });
  const h = harness({ store, resolveRefs: async () => [dirtyRef()] });
  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 4 * 60_000, 'the remaining time is kept, not reset to a full interval');
});

test('a stale deadline further out than the interval cannot park the timer for hours', async () => {
  const store = fakeStore({ nextRunAt: NOW + 10 * 60 * 60_000, failures: 0, warning: null });
  const h = harness({ store, resolveRefs: async () => [dirtyRef()] });
  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 15 * 60_000);
});

test('the heartbeat runs a tick whose timer is overdue and replaces that timer', async () => {
  const h = harness({ resolveRefs: async () => [dirtyRef()] });
  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 15 * 60_000);

  h.advance(15 * 60_000 + 1_000);
  await h.heartbeat.fireUntil(() => h.runs.length > 0);

  assert.equal(h.runs.length, 1, 'the overdue schedule ran instead of waiting for another interval');
  assert.equal(h.timers.pending.ms, 15 * 60_000, 'a fresh timer was armed from the completed run');
});

test('the heartbeat does nothing before the deadline', async () => {
  const h = harness({ resolveRefs: async () => [dirtyRef()] });
  await h.schedule.start();
  h.advance(60_000);
  await h.heartbeat.fire();
  assert.equal(h.runs.length, 0);
  assert.equal(h.timers.pending.ms, 15 * 60_000);
});

test('reconfigure applies a new interval immediately and clears the backoff', async () => {
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async () => okJob([{ state: 'failed', action: 'push-failed' }]),
  });
  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();
  assert.match(h.schedule.state().pausedReason, /退避/);

  h.stored.minutes = 30;
  const state = await h.schedule.reconfigure();
  assert.equal(state.minutes, 30);
  assert.equal(state.failures, 0);
  assert.equal(state.pausedReason, null);
  assert.equal(h.timers.pending.ms, 30 * 60_000);
  assert.equal(h.timers.pending.id > 1, true, 'the old timer was replaced, not stacked');
});

test('stop clears both timers and refuses further ticks', async () => {
  const h = harness();
  await h.schedule.start();
  assert.ok(h.timers.pending !== null);
  assert.ok(h.heartbeat.pending !== null);

  h.schedule.stop();
  assert.equal(h.timers.pending, null);
  assert.equal(h.heartbeat.pending, null);
  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.stopped);
});

test('normalizeScheduleState drops malformed bookkeeping instead of trusting it', () => {
  assert.deepEqual(normalizeScheduleState(null), { lastRun: null, nextRunAt: null, failures: 0, warning: null });
  const value = normalizeScheduleState({
    lastRun: { at: 1, outcome: 'ran', total: 'x', message: 42 },
    nextRunAt: 'soon',
    failures: -4,
    warning: '',
  });
  assert.equal(value.nextRunAt, null);
  assert.equal(value.failures, 0);
  assert.equal(value.warning, null);
  assert.equal(value.lastRun.total, 0);
  assert.equal(value.lastRun.message, '');
});
