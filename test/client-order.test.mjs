/**
 * Card strip order, pinned without a browser: needs-action cards lead, and
 * within each group the newest last commit sits closest to the left.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

function loadClient() {
  let entry = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { entry = spec; } } },
  };
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
  assert.equal(entry?.id, 'dsh-workaround-git');
  return entry.factory((name) => {
    assert.equal(name, 'react');
    return { createElement() { return null; } };
  });
}

const { compareRepoCards } = loadClient();

function card(name, rank, at) {
  return {
    repo: { repo: name, lastCommit: at === undefined ? null : { at } },
    rank,
  };
}

const names = (items) => items.map((item) => item.repo.repo);

test('cards with work come first, and each group is newest last commit first', () => {
  const cards = [
    card('idle-21h', 1, 1000),
    card('work-5d', 0, 200),
    card('idle-3h', 1, 5000),
    card('work-22m', 0, 8000),
    card('idle-5d', 1, 300),
    card('idle-undated', 1, undefined),
    card('work-undated', 0, null),
    card('work-1h', 0, 4000),
  ];
  assert.deepEqual(names([...cards].sort(compareRepoCards)), [
    'work-22m', 'work-1h', 'work-5d', 'work-undated',
    'idle-3h', 'idle-21h', 'idle-5d', 'idle-undated',
  ]);
});

test('equal timestamps and missing stamps keep the host order within a group', () => {
  const tied = [
    card('first', 1, 1000),
    card('second', 1, 1000),
    card('undated-a', 1, undefined),
    card('undated-b', 1, null),
  ];
  assert.deepEqual(names([...tied].sort(compareRepoCards)), ['first', 'second', 'undated-a', 'undated-b']);
});
