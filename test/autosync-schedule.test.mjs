/**
 * Periodic full sync: timer arming, idle skipping, failure auto-pause.
 *
 * Every case injects the clock, the timer and the pipeline, so the schedule is
 * exercised without waiting and without touching a repository. The two probe
 * cases use a real fixture workspace because "is there anything to do" is a
 * question only real `git status` can answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSchedule, FAILURE_LIMIT, OUTCOMES } from '../lib/autosync-schedule.mjs';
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
 * One scheduler with everything faked. `stored` is the "file on disk": a
 * successful pause writes it, and the next tick reads it back — the same path
 * the real host takes through `managed.json`.
 */
function harness(overrides = {}) {
  const timers = fakeTimers();
  const runs = [];
  const saved = [];
  let now = 1_700_000_000_000;
  const stored = { enabled: true, minutes: 15 };
  const base = {
    readSettings: async () => ({ ...stored }),
    saveSettings: async (value) => {
      Object.assign(stored, value);
      saved.push({ ...value });
      return { ...value };
    },
    resolveRefs: async () => [],
    run: async (input) => {
      runs.push(input);
      return okJob();
    },
    clock: () => now,
    setTimer: timers.set,
    clearTimer: timers.clear,
  };
  const schedule = createSchedule({ ...base, ...overrides });
  return {
    schedule,
    timers,
    runs,
    saved,
    stored,
    advance: (ms) => { now += ms; },
    now: () => now,
  };
}

const dirtyRef = () => ({ workspacePath: ws.root, repoPath: ws.paths.dirty });
const cleanRef = () => ({ workspacePath: ws.root, repoPath: ws.paths.app });

test('a disabled schedule arms no timer and runs nothing', async () => {
  const h = harness();
  h.stored.enabled = false;

  await h.schedule.start();
  assert.equal(h.timers.pending, null, 'no timer without an explicit opt-in');

  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.disabled);
  assert.equal(h.runs.length, 0);
  assert.equal(h.schedule.state().enabled, false);
});

test('an enabled schedule arms the chosen interval and runs the same job on the timer', async () => {
  const h = harness({ resolveRefs: async () => [dirtyRef()], run: async (input) => { h.runs.push(input); return okJob(); } });

  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 15 * 60_000);
  assert.equal(h.schedule.state().nextRunAt, h.now() + 15 * 60_000);

  await h.timers.fire();

  assert.equal(h.runs.length, 1);
  assert.equal(h.runs[0].source, 'auto', 'the timer is not a manual click');
  assert.equal(h.runs[0].refs.length, 1);
  assert.equal(h.schedule.state().lastRun.outcome, OUTCOMES.ran);
  assert.equal(h.schedule.state().lastRun.okCount, 1);
  assert.equal(h.schedule.state().lastRun.jobId, 'job-1');
  assert.equal(h.timers.pending.ms, 15 * 60_000, 'the next run is armed after this one finished');
});

test('a clean workspace costs nothing: no pipeline, no model call, no fetch', async () => {
  const h = harness({ resolveRefs: async () => [cleanRef()], run: async () => { throw new Error('must not run'); } });

  await h.schedule.start();
  await h.timers.fire();

  const last = h.schedule.state().lastRun;
  assert.equal(last.outcome, OUTCOMES.idle);
  assert.equal(last.total, 1);
  assert.equal(h.runs.length, 0, 'the pipeline never starts on an idle workspace');
});

test('a repository with local work is passed to the pipeline', async () => {
  const h = harness({
    resolveRefs: async () => [cleanRef(), { workspacePath: ws.root, repoPath: ws.paths.ahead }],
  });
  await h.schedule.start();
  await h.timers.fire();

  assert.equal(h.runs.length, 1);
  assert.deepEqual(h.runs[0].refs.map((ref) => ref.repoPath), [ws.paths.ahead], 'only the repository with work is sent');
});

test('no managed repositories records why nothing ran', async () => {
  const h = harness({ resolveRefs: async () => [] });
  await h.schedule.start();
  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.empty);
  assert.equal(h.runs.length, 0);
});

test(`${FAILURE_LIMIT} failing ticks switch the schedule off and persist that decision`, async () => {
  const failing = async () => okJob([{ state: 'failed', action: 'fetch-failed' }, { state: 'done', action: 'synced' }]);
  const h = harness({ resolveRefs: async () => [dirtyRef()], run: failing });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();

  const state = h.schedule.state();
  assert.equal(state.enabled, false);
  assert.match(state.pausedReason, /连续 3 次/);
  assert.deepEqual(h.saved.at(-1), { enabled: false, minutes: 15 });
  assert.equal(h.stored.enabled, false, 'the decision survives to the next tick');
  assert.equal(h.timers.pending, null, 'no further run is armed');

  // A tick after the pause reads the persisted setting and does nothing.
  const before = h.runs.length;
  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.disabled);
  assert.equal(h.runs.length, before);
});

test('a model outage (skipped rows, no failure rows) still trips the limit', async () => {
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async () => okJob([{ state: 'skipped', action: 'no-message' }]),
  });

  await h.schedule.start();
  for (let index = 0; index < FAILURE_LIMIT; index += 1) await h.schedule.tick();

  assert.equal(h.schedule.state().enabled, false);
  assert.match(h.schedule.state().lastRun.message, /没有同步成功|1 个/);
});

test('a successful run resets the failure counter', async () => {
  let mode = 'fail';
  const h = harness({
    resolveRefs: async () => [dirtyRef()],
    run: async () => (mode === 'fail'
      ? okJob([{ state: 'failed', action: 'push-failed' }])
      : okJob()),
  });

  await h.schedule.start();
  await h.schedule.tick();
  await h.schedule.tick();
  mode = 'ok';
  await h.schedule.tick();
  mode = 'fail';
  await h.schedule.tick();
  await h.schedule.tick();

  const state = h.schedule.state();
  assert.equal(state.enabled, true, 'two failures, a success, then two more must not trip the limit');
  assert.equal(state.failures, 2);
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

test('reconfigure applies a new interval immediately', async () => {
  const h = harness({ resolveRefs: async () => [dirtyRef()] });
  await h.schedule.start();
  assert.equal(h.timers.pending.ms, 15 * 60_000);

  h.stored.minutes = 30;
  const state = await h.schedule.reconfigure();
  assert.equal(state.minutes, 30);
  assert.equal(h.timers.pending.ms, 30 * 60_000);
  assert.equal(h.timers.pending.id, 2, 'the old timer was replaced, not stacked');
});

test('stop clears the timer and refuses further ticks', async () => {
  const h = harness();
  await h.schedule.start();
  assert.ok(h.timers.pending !== null);

  h.schedule.stop();
  assert.equal(h.timers.pending, null);
  const last = await h.schedule.tick();
  assert.equal(last.outcome, OUTCOMES.stopped);
});
