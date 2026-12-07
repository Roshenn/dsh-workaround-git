/**
 * Panel entry cache: stale-while-revalidate, one refresh at a time, and a disk
 * snapshot the first open after a restart can paint.
 *
 * The clock, the TTL and the file are injected, so every state is reachable
 * without waiting and nothing is written outside the test's temp directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPanelCache, PANEL_STATE_FILE, STATE_TTL_MS } from '../lib/panel-cache.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wg-cache-'));
  // The snapshot write is fire-and-forget, so a cleanup can race it on Windows.
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

function counterLoader(value) {
  const state = { calls: 0 };
  async function loader() {
    state.calls += 1;
    return typeof value === 'function' ? value(state.calls) : value;
  }
  return { loader, state };
}

/** Let a fire-and-forget refresh finish (the loader resolves in microtasks). */
const settle = () => new Promise((resolvePromise) => setImmediate(resolvePromise));

/** The disk write is fire-and-forget; wait for the snapshot instead of guessing. */
async function waitForSnapshot(file, { timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  }
  throw new Error(`panel snapshot was not written: ${file}`);
}

test('a cold read loads once, stamps generatedAt and persists the snapshot', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, PANEL_STATE_FILE);
  let now = 1_000_000;
  const { loader, state } = counterLoader([{ id: 'w1', repos: [] }]);
  const cache = createPanelCache({ file, clock: () => now });

  const first = await cache.read({ key: 'k1', loader });
  assert.deepEqual(first.data, [{ id: 'w1', repos: [] }]);
  assert.equal(first.generatedAt, now);
  assert.equal(first.stale, false);
  assert.equal(state.calls, 1);

  const second = await cache.read({ key: 'k1', loader });
  assert.equal(state.calls, 1, 'a fresh read answered from memory');
  assert.equal(second.generatedAt, first.generatedAt);

  await settle();
  const saved = await waitForSnapshot(file);
  assert.equal(saved.key, 'k1');
  assert.equal(saved.generatedAt, now);
  assert.deepEqual(saved.data, [{ id: 'w1', repos: [] }]);
});

test('a poll whose since matches a fresh read answers unchanged without a loader call', async (t) => {
  const dir = await tempDir(t);
  const { loader, state } = counterLoader([]);
  let now = 5_000;
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE), clock: () => now });

  const first = await cache.read({ key: 'k', loader });
  now += STATE_TTL_MS - 1;
  const poll = await cache.read({ key: 'k', loader, since: first.generatedAt });

  assert.equal(poll.unchanged, true);
  assert.equal(poll.generatedAt, first.generatedAt);
  assert.equal(state.calls, 1);
});

test('a stale read answers immediately and refreshes once in the background', async (t) => {
  const dir = await tempDir(t);
  let now = 10_000;
  const { loader, state } = counterLoader((call) => [{ id: `w${call}` }]);
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE), clock: () => now });

  await cache.read({ key: 'k', loader });
  now += STATE_TTL_MS + 1;

  const stale = await cache.read({ key: 'k', loader });
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshing, true, 'the refresh is already in flight');
  assert.deepEqual(stale.data, [{ id: 'w1' }], 'the caller got the cached cards, not a wait');

  await settle();
  const fresh = await cache.read({ key: 'k', loader });
  assert.equal(fresh.stale, false);
  assert.deepEqual(fresh.data, [{ id: 'w2' }]);
  assert.equal(state.calls, 2);
});

test('wait: true blocks on the refresh instead of returning the cached read', async (t) => {
  const dir = await tempDir(t);
  let now = 20_000;
  const { loader, state } = counterLoader((call) => [{ id: `w${call}` }]);
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE), clock: () => now });

  await cache.read({ key: 'k', loader });
  now += STATE_TTL_MS + 1;

  const waited = await cache.read({ key: 'k', loader, wait: true });
  assert.deepEqual(waited.data, [{ id: 'w2' }]);
  assert.equal(waited.stale, false);
  assert.equal(state.calls, 2);
});

test('force: true ignores both memory and disk, then waits', async (t) => {
  const dir = await tempDir(t);
  let now = 30_000;
  const { loader, state } = counterLoader((call) => [{ id: `w${call}` }]);
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE), clock: () => now });

  await cache.read({ key: 'k', loader });
  now += 1;
  const forced = await cache.read({ key: 'k', loader, force: true });
  assert.deepEqual(forced.data, [{ id: 'w2' }]);
  assert.equal(state.calls, 2);
});

test('overlapping reads join one refresh instead of scanning twice', async (t) => {
  const dir = await tempDir(t);
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  const state = { calls: 0 };
  const loader = async () => {
    state.calls += 1;
    await gate;
    return [{ id: 'w' }];
  };
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE) });

  const first = cache.read({ key: 'k', loader });
  const second = cache.read({ key: 'k', loader });
  release();
  await Promise.all([first, second]);
  assert.equal(state.calls, 1, 'one git scan for two requests');
});

test('a changed selection is a cache miss, never stale cards for a removed workspace', async (t) => {
  const dir = await tempDir(t);
  const { loader, state } = counterLoader((call) => [{ id: call === 1 ? 'old' : 'new' }]);
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE) });

  await cache.read({ key: 'selection-a', loader });
  const other = await cache.read({ key: 'selection-b', loader });
  assert.deepEqual(other.data, [{ id: 'new' }]);
  assert.equal(state.calls, 2);
});

test('a new instance over the same file paints from disk before it revalidates', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, PANEL_STATE_FILE);
  let now = 40_000;
  const first = createPanelCache({ file, clock: () => now });
  await first.read({ key: 'k', loader: async () => [{ id: 'w1' }] });
  await waitForSnapshot(file);

  now = 40_000 + STATE_TTL_MS + 1;
  const { loader, state } = counterLoader([{ id: 'w2' }]);
  const restarted = createPanelCache({ file, clock: () => now });
  const fromDisk = await restarted.read({ key: 'k', loader });
  assert.deepEqual(fromDisk.data, [{ id: 'w1' }], 'the previous process snapshot is painted');
  assert.equal(fromDisk.stale, true, 'and it is marked stale, not presented as current');
  assert.equal(state.calls, 1, 'a refresh was started behind the paint');

  await settle();
  const revalidated = await restarted.read({ key: 'k', loader });
  assert.deepEqual(revalidated.data, [{ id: 'w2' }]);
});

test('invalidate drops the cached read so the next request refreshes', async (t) => {
  const dir = await tempDir(t);
  let now = 50_000;
  const { loader, state } = counterLoader((call) => [{ id: `w${call}` }]);
  const cache = createPanelCache({ file: join(dir, PANEL_STATE_FILE), clock: () => now });

  await cache.read({ key: 'k', loader });
  cache.invalidate();
  now += 1;
  const after = await cache.read({ key: 'k', loader });
  assert.deepEqual(after.data, [{ id: 'w2' }]);
  assert.equal(state.calls, 2);
});

test('a corrupt or foreign snapshot file is ignored and rebuilt', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, PANEL_STATE_FILE);
  await writeFile(file, '{ not json', 'utf8');

  const { loader, state } = counterLoader([{ id: 'w1' }]);
  const cache = createPanelCache({ file });
  const read = await cache.read({ key: 'k', loader });
  assert.deepEqual(read.data, [{ id: 'w1' }]);
  assert.equal(state.calls, 1);
});
