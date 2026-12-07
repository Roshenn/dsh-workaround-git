/**
 * End-to-end smoke for the panel API, without the dsh shell.
 *
 * Builds a throwaway workspace with one git repo, points DSH_HOME at a temp
 * directory whose storage registry lists it, mounts the API handler on a real
 * http server, and walks the same sequence the browser half sends:
 * workspaces → managed → state → stage → suggest → commit, then the file-level
 * actions (stage/unstage paths, diff, history, discard, ignore, stash,
 * branches, switch).
 *
 * The llm service is faked with an async generator so the suggest path is
 * exercised without a provider; the OS opener is not called (it would open a
 * window on the machine running the smoke).
 */
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiHandler } from '../lib/api.mjs';

function sh(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

const home = await mkdtemp(join(tmpdir(), 'wg-home-'));
const workspace = await mkdtemp(join(tmpdir(), 'wg-ws-'));
const rootRepo = await mkdtemp(join(tmpdir(), 'wg-root-'));
const bare = join(home, 'origin.git');
const repo = join(workspace, 'demo');

async function setup() {
  await mkdir(join(home, 'storages'), { recursive: true });
  await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
    tables: {
      workspaces: {
        demo: { title: 'demo', path: workspace },
        root: { title: 'root-repo', path: rootRepo },
      },
    },
  }), 'utf8');

  // A real local remote so /fetch can be exercised end to end.
  sh(home, 'init', '--bare', '-q', 'origin.git');

  await mkdir(repo, { recursive: true });
  sh(repo, 'init', '-q');
  sh(repo, 'config', 'user.email', 'smoke@example.com');
  sh(repo, 'config', 'user.name', 'Smoke');
  await writeFile(join(repo, 'readme.txt'), 'one\n', 'utf8');
  sh(repo, 'add', 'readme.txt');
  sh(repo, 'commit', '-q', '-m', 'chore: initial commit');
  sh(repo, 'remote', 'add', 'origin', bare);
  sh(repo, 'push', '-q', '-u', 'origin', 'HEAD');
  await writeFile(join(repo, 'readme.txt'), 'one\ntwo\n', 'utf8');

  sh(rootRepo, 'init', '-q');
  sh(rootRepo, 'config', 'user.email', 'smoke@example.com');
  sh(rootRepo, 'config', 'user.name', 'Smoke');
  await writeFile(join(rootRepo, 'root.txt'), 'root\n', 'utf8');
}

function fakeLlm() {
  return {
    stream: async function* stream() {
      yield { type: 'text-delta', text: 'feat(panel): add workaround git panel\n\n' };
      yield { type: 'text-delta', text: '- list managed workspaces\n- draft messages with the model\n' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
}

const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) {
    if (name === 'llm') return fakeLlm();
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) };
    // The handler refuses every request when this service is missing, so the
    // smoke has to stand in for the host's Connection fence. `admit` is the
    // whole contract: the real one answers 401/403 from the Host/Origin check
    // plus the browser-auth cookie.
    if (name === 'connection') return { requestRejection: () => undefined };
    return undefined;
  },
};

/**
 * Stand-in for the host scheduler: records `reconfigure` so the smoke can prove
 * a settings POST re-arms the timer immediately, and answers `state()` with the
 * shape the panel reads.
 */
const scheduleCalls = { reconfigure: 0 };
const scheduleStub = {
  state: () => ({
    enabled: true,
    minutes: 30,
    lastRun: { at: Date.now() - 60_000, outcome: 'skipped-idle', total: 2, okCount: 0, skippedCount: 0, failedCount: 0, elapsedMs: 0, message: '全部仓库干净且与远端一致' },
    nextRunAt: Date.now() + 30 * 60_000,
    pausedReason: null,
    failures: 0,
    running: false,
  }),
  async reconfigure() {
    scheduleCalls.reconfigure += 1;
    return scheduleStub.state();
  },
};

const server = createServer(createApiHandler(ctx, { schedule: scheduleStub }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/workaround-git/api`;

async function api(method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(`${method} ${path} → ${response.status} ${payload.error?.message}`);
  return payload.data;
}

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`ok   ${name}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${name} ${detail}`);
}

/**
 * The access gate, exercised both ways: a fence that refuses must stop every
 * route (no route metadata leaks, no git runs), and a host with no fence at all
 * must answer 503 instead of turning into an open API.
 */
async function gateCheck() {
  const cases = [
    ['a 401 fence', () => ({ requestRejection: () => 401 }), 401],
    ['a 403 fence', () => ({ requestRejection: () => 403 }), 403],
    ['no connection service', () => undefined, 503],
  ];
  for (const [label, connectionOf, expected] of cases) {
    const gateCtx = {
      logger: ctx.logger,
      get: (name) => (name === 'connection' ? connectionOf() : undefined),
    };
    const gateServer = createServer(createApiHandler(gateCtx));
    await new Promise((resolve) => gateServer.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${gateServer.address().port}/workaround-git/api`;
      const health = await fetch(`${origin}/health`);
      const payload = await health.json();
      check(`gate: ${label} refuses /api/health with ${expected}`,
        health.status === expected && payload.ok === false, `${health.status} ${JSON.stringify(payload)}`);
      // A data route must be refused by the same gate, not by its own handler.
      const data = await fetch(`${origin}/workspaces`);
      check(`gate: ${label} refuses data routes too`, data.status === expected, String(data.status));
      await data.text();
    } finally {
      await new Promise((resolve) => gateServer.close(resolve));
    }
  }
}

const repoBody = { workspaceId: 'demo', repo };

/** Start one-click sync and poll its job snapshot the way the panel does. */
async function autosyncJob() {
  const started = await api('POST', '/autosync', {});
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = await api('GET', `/autosync/${started.jobId}`);
    if (job.status !== 'running') return job;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`autosync job ${started.jobId} did not finish`);
}

try {
  process.env.DSH_HOME = home;
  await setup();

  await gateCheck();

  const listed = await api('GET', '/workspaces');
  const found = listed.workspaces.find((entry) => entry.path === workspace);
  const foundRoot = listed.workspaces.find((entry) => entry.path === rootRepo);
  check('workspaces lists the temp workspace', found !== undefined && foundRoot !== undefined);
  check('a workspace holding a nested repo is "contains"', found?.git === 'contains', `got ${found?.git}`);
  check('a workspace that is itself a repo is "git"', foundRoot?.git === 'git', `got ${foundRoot?.git}`);

  const saved = await api('POST', '/managed', { workspaces: [{ id: 'demo', path: workspace, title: 'demo' }] });
  check('managed saved', saved.managed.workspaces.length === 1);

  let state = await api('GET', '/state');
  let repoRow = state.workspaces[0]?.repos?.[0];
  check('state reports the repo', repoRow?.repo === 'demo');
  check('state reports the modified file under changes', repoRow?.groups?.changes?.some((file) => file.path === 'readme.txt'), JSON.stringify(repoRow?.groups));
  check('state reports the branch', repoRow?.branch === 'main' || repoRow?.branch === 'master', repoRow?.branch);
  check('state reports the origin remote', repoRow?.remote?.name === 'origin' && repoRow?.remote?.url === bare, JSON.stringify(repoRow?.remote));

  // The entry read is cached stale-while-revalidate: the cold read stamps
  // `generatedAt`, a poll with `since` answers `unchanged` instead of paying for
  // a second git scan, and a plain second read inside the TTL reuses the cache.
  check('state stamps the read and is fresh on a cold read',
    typeof state.generatedAt === 'number' && state.stale === false,
    JSON.stringify({ generatedAt: state.generatedAt, stale: state.stale }));
  const unchangedPoll = await api('GET', `/state?since=${state.generatedAt}`);
  check('an unchanged poll answers unchanged instead of a full read',
    unchangedPoll.unchanged === true && unchangedPoll.generatedAt === state.generatedAt,
    JSON.stringify(unchangedPoll));
  const cachedRead = await api('GET', '/state');
  check('a second read inside the TTL reuses the cached state',
    cachedRead.generatedAt === state.generatedAt && cachedRead.stale === false,
    JSON.stringify({ generatedAt: cachedRead.generatedAt, stale: cachedRead.stale }));

  const stagedAll = await api('POST', '/stage', repoBody);
  check('stage all', stagedAll.action === 'staged-all', JSON.stringify(stagedAll));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('staged file moves to the staged group', repoRow?.groups?.staged?.some((file) => file.path === 'readme.txt'));

  const draft = await api('POST', '/suggest', repoBody);
  check('suggest returns a message', typeof draft.message === 'string' && draft.message.startsWith('feat(panel)'), JSON.stringify(draft));

  const commit = await api('POST', '/commit', { ...repoBody, message: draft.message });
  check('commit succeeds', commit.ok === true && typeof commit.commit === 'string', JSON.stringify(commit));

  const log = sh(repo, 'log', '-1', '--pretty=%s').trim();
  check('commit landed in the repo', log === 'feat(panel): add workaround git panel', log);

  const pushedOnce = await api('POST', '/push', repoBody);
  check('push updates the remote', pushedOnce.ok === true, JSON.stringify(pushedOnce));

  // ── file-level actions ────────────────────────────────────────────────────
  await writeFile(join(repo, 'new-file.txt'), 'hello\n', 'utf8');
  await writeFile(join(repo, 'readme.txt'), 'one\ntwo\nthree\n', 'utf8');

  const stagedOne = await api('POST', '/stage', { ...repoBody, paths: ['new-file.txt'] });
  check('stage one path', stagedOne.action === 'staged', JSON.stringify(stagedOne));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('path staging lands in staged', repoRow?.groups?.staged?.some((file) => file.path === 'new-file.txt'));
  check('unstaged edit stays in changes', repoRow?.groups?.changes?.some((file) => file.path === 'readme.txt'));

  const unstaged = await api('POST', '/unstage', { ...repoBody, paths: ['new-file.txt'] });
  check('unstage one path', unstaged.action === 'unstaged', JSON.stringify(unstaged));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('unstage returns it to changes', repoRow?.groups?.changes?.some((file) => file.path === 'new-file.txt'));

  const diff = await api('POST', '/diff', { ...repoBody, path: 'new-file.txt' });
  check('diff of an untracked file is synthetic', diff.untracked === true && /new file/.test(diff.text), diff.text?.slice(0, 80));

  const history = await api('POST', '/history', { ...repoBody, path: 'readme.txt' });
  check('history lists commits', history.commits.length >= 2, JSON.stringify(history.commits?.length));

  const discarded = await api('POST', '/discard', { ...repoBody, paths: ['readme.txt', 'new-file.txt'] });
  check('discard reports both files', discarded.ok === true, JSON.stringify(discarded.results));
  const restored = (await readFile(join(repo, 'readme.txt'), 'utf8')).replace(/\r\n/g, '\n');
  check('discard restored the tracked file', restored === 'one\ntwo\n', JSON.stringify(restored));
  check('discard deleted the untracked file', !existsSync(join(repo, 'new-file.txt')));

  await writeFile(join(repo, 'ignored.tmp'), 'x\n', 'utf8');
  const ignored = await api('POST', '/ignore', { ...repoBody, path: 'ignored.tmp', mode: 'file' });
  const ignoredAgain = await api('POST', '/ignore', { ...repoBody, path: 'ignored.tmp', mode: 'file' });
  check('ignore rule appended once', ignored.added === true && ignoredAgain.added === false, JSON.stringify({ ignored, ignoredAgain }));
  check('gitignore contains the rule', (await readFile(join(repo, '.gitignore'), 'utf8')).includes('/ignored.tmp'));

  await writeFile(join(repo, 'readme.txt'), 'one\ntwo\nfour\n', 'utf8');
  const stashed = await api('POST', '/stash', { ...repoBody, paths: ['readme.txt'] });
  check('stash succeeds', stashed.ok === true, JSON.stringify(stashed));
  check('stash cleaned the worktree', sh(repo, 'status', '--porcelain', '--', 'readme.txt').trim() === '');
  sh(repo, 'stash', 'pop');

  sh(repo, 'branch', 'feature');
  const branches = await api('POST', '/branches', repoBody);
  check('branches lists feature', branches.branches.some((branch) => branch.name === 'feature'), JSON.stringify(branches.branches));
  const switched = await api('POST', '/branch-switch', { ...repoBody, branch: 'feature' });
  check('branch switch works', switched.ok === true, JSON.stringify(switched));
  await api('POST', '/branch-switch', { ...repoBody, branch: repoRow.branch });

  // ── remote update check ───────────────────────────────────────────────────
  const clone = await mkdtemp(join(tmpdir(), 'wg-clone-'));
  sh(home, 'clone', '-q', bare, clone);
  sh(clone, 'config', 'user.email', 'smoke@example.com');
  sh(clone, 'config', 'user.name', 'Smoke');
  await writeFile(join(clone, 'remote-advance.txt'), 'remote\n', 'utf8');
  sh(clone, 'add', '.');
  sh(clone, 'commit', '-q', '-m', 'feat: remote advance');
  sh(clone, 'push', '-q');
  const fetched = await api('POST', '/fetch', {});
  check('fetch runs for every managed repo', fetched.fetched >= 1 && fetched.failed === 0, JSON.stringify(fetched));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('state reports the remote advance after fetch', (repoRow?.behind ?? 0) >= 1, JSON.stringify({ behind: repoRow?.behind, ahead: repoRow?.ahead }));
  await rm(clone, { recursive: true, force: true });

  // ── batch pull / push / suggest ───────────────────────────────────────────
  sh(repo, 'restore', '--worktree', '--', 'readme.txt');
  await rm(join(repo, '.gitignore'), { force: true });
  await rm(join(repo, 'ignored.tmp'), { force: true });
  const pulled = await api('POST', '/batch', { action: 'pull' });
  check('batch pull fast-forwards behind repos', pulled.okCount >= 1 && pulled.skippedCount === 0, JSON.stringify(pulled));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('batch pull cleared behind', (repoRow?.behind ?? 0) === 0, JSON.stringify({ behind: repoRow?.behind, ahead: repoRow?.ahead }));

  await writeFile(join(repo, 'batch-push.txt'), 'batch\n', 'utf8');
  await api('POST', '/stage', { ...repoBody, paths: ['batch-push.txt'] });
  await api('POST', '/commit', { ...repoBody, message: 'test: batch push' });
  const pushed = await api('POST', '/batch', { action: 'push' });
  check('batch push pushes commits', pushed.okCount >= 1, JSON.stringify(pushed));
  check('remote received the pushed commit', sh(bare, 'log', '-1', '--pretty=%s').trim() === 'test: batch push', sh(bare, 'log', '-1', '--pretty=%s'));

  await writeFile(join(repo, 'draft.txt'), 'draft\n', 'utf8');
  const batchDraft = await api('POST', '/batch', { action: 'suggest' });
  check(
    'batch suggest returns drafts',
    batchDraft.results.some((row) => row.ok && typeof row.message === 'string' && row.message.startsWith('feat(panel)')),
    JSON.stringify(batchDraft.results),
  );

  const batchCommit = await api('POST', '/batch', {
    action: 'commit',
    messages: { [repo]: 'test: batch stage commit' },
  });
  check(
    'batch commit stages and commits',
    batchCommit.okCount >= 1 && sh(repo, 'log', '-1', '--pretty=%s').trim() === 'test: batch stage commit',
    JSON.stringify(batchCommit),
  );
  const cleanNoop = await api('POST', '/batch', { action: 'commit', messages: {} });
  check(
    'batch commit reports nothing for clean repos instead of skipping them',
    cleanNoop.okCount === 0 && cleanNoop.skippedCount === 0 && cleanNoop.failedCount === 0,
    JSON.stringify(cleanNoop),
  );
  await writeFile(join(repo, 'batch-skip.txt'), 'skip\n', 'utf8');
  const batchSkip = await api('POST', '/batch', { action: 'commit', messages: {} });
  check('batch commit skips a dirty repo without a message', batchSkip.skippedCount >= 1 && batchSkip.okCount === 0, JSON.stringify(batchSkip));

  let refused = null;
  try {
    await api('POST', '/stage', { ...repoBody, paths: ['../outside.txt'] });
  } catch (error) {
    refused = error.message;
  }
  check('a path outside the repo is refused', refused !== null && /inside the repository/.test(refused), refused ?? 'no error');

  // ── one-click sync ───────────────────────────────────────────────────────
  // One click starts a host-side job; the panel polls it for per-stage progress.
  // `batch-skip.txt` is still untracked here, so this run has real work to do.
  const syncedJob = await autosyncJob();
  check(
    'autosync syncs the managed repo',
    syncedJob.okCount >= 1 && syncedJob.skippedCount === 0 && syncedJob.failedCount === 0,
    JSON.stringify({ ok: syncedJob.okCount, skipped: syncedJob.skippedCount, failed: syncedJob.failedCount }),
  );
  const syncRow = syncedJob.rows?.[0] ?? {};
  check(
    'autosync runs every stage in order',
    syncRow.steps?.fetch === 'done' && syncRow.steps?.draft === 'done' && syncRow.steps?.commit === 'done'
      && syncRow.steps?.merge === 'done' && syncRow.steps?.push === 'done',
    JSON.stringify(syncRow.steps),
  );
  check(
    'autosync reports per-stage timings',
    Object.keys(syncRow.ms ?? {}).length >= 3 && typeof syncedJob.elapsedMs === 'number',
    JSON.stringify(syncRow.ms),
  );
  check('autosync committed the local change', sh(repo, 'log', '-1', '--pretty=%s').trim() === 'feat(panel): add workaround git panel', sh(repo, 'log', '-1', '--pretty=%s'));
  check('autosync pushed it to the remote', sh(bare, 'log', '-1', '--pretty=%s').trim() === 'feat(panel): add workaround git panel', sh(bare, 'log', '-1', '--pretty=%s'));
  const syncedAgain = await autosyncJob();
  check(
    'autosync is idempotent on a clean repo',
    syncedAgain.okCount === 1 && syncedAgain.rows[0].steps.draft === 'skipped',
    JSON.stringify(syncedAgain.rows?.[0]?.steps),
  );
  let missingJob = null;
  try {
    await api('GET', '/autosync/no-such-job');
  } catch (error) {
    missingJob = error.message;
  }
  check('an unknown autosync job is a 404', missingJob !== null && /no sync job/.test(missingJob), missingJob ?? 'no error');

  // ── periodic full sync setting ────────────────────────────────────────────
  // The gear popover writes one setting and the host applies it to the live
  // timer; a mismatch would leave the panel showing an interval the scheduler
  // never uses, so the round trip is checked through `/state` and `/managed`.
  const configDefault = await api('GET', '/autosync-config');
  check('autosync-config defaults to off', configDefault.enabled === false && configDefault.minutes === 15, JSON.stringify(configDefault));

  const configOn = await api('POST', '/autosync-config', { enabled: true, minutes: 30 });
  check('autosync-config stores the chosen interval', configOn.enabled === true && configOn.minutes === 30, JSON.stringify(configOn));
  check('autosync-config applies it to the running scheduler', scheduleCalls.reconfigure === 1, String(scheduleCalls.reconfigure));
  check('a settings save reports the last automatic run', configOn.lastRun?.outcome === 'skipped-idle', JSON.stringify(configOn.lastRun));

  state = await api('GET', '/state');
  check('state carries the periodic-sync block', state.autoSync?.enabled === true && state.autoSync?.minutes === 30, JSON.stringify(state.autoSync));
  const managedAfterConfig = await api('GET', '/managed');
  check('a settings save keeps the managed workspace list', managedAfterConfig.workspaces.length > 0, String(managedAfterConfig.workspaces?.length));

  const configOff = await api('POST', '/autosync-config', { enabled: false });
  check('turning it off keeps the interval', configOff.enabled === false && configOff.minutes === 30, JSON.stringify(configOff));

  let badMinutes = null;
  try {
    await api('POST', '/autosync-config', { minutes: 7 });
  } catch (error) {
    badMinutes = error.message;
  }
  check('an interval outside 5/15/30/60 is refused', badMinutes !== null && /5, 15, 30, 60/.test(badMinutes), badMinutes ?? 'no error');

  // ── conflict lane ─────────────────────────────────────────────────────────
  const baseBranch = repoRow.branch;
  sh(repo, 'switch', '-q', '-c', 'smoke-conflict');
  await writeFile(join(repo, 'readme.txt'), 'branch side\n', 'utf8');
  sh(repo, 'commit', '-q', '-am', 'test: conflict side');
  sh(repo, 'switch', '-q', baseBranch);
  await writeFile(join(repo, 'readme.txt'), 'main side\n', 'utf8');
  sh(repo, 'commit', '-q', '-am', 'test: main side');
  try {
    sh(repo, 'merge', 'smoke-conflict');
  } catch {
    // the conflict is the point
  }
  // The merge above was produced by `sh` (git outside the API), so the cached
  // read cannot know about it: `?refresh=1` is the caller saying "read git now".
  state = await api('GET', '/state?refresh=1');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('state exposes the in-progress merge', repoRow?.sequencer === 'merge', JSON.stringify(repoRow?.sequencer));
  check(
    'state names the conflicted file',
    JSON.stringify((repoRow?.groups?.conflicts ?? []).map((file) => file.path)) === JSON.stringify(['readme.txt']),
    JSON.stringify(repoRow?.groups?.conflicts),
  );
  const resolved = await api('POST', '/resolve', { ...repoBody, path: 'readme.txt', strategy: 'theirs' });
  check('resolve takes one side and stages it', resolved.ok === true && resolved.action === 'resolved', JSON.stringify(resolved));
  let blockedCommit = null;
  try {
    await api('POST', '/commit', { ...repoBody, message: 'test: would conclude silently' });
  } catch (error) {
    blockedCommit = error.message;
  }
  check('commit refuses to conclude a merge without allowSequencer', blockedCommit !== null, blockedCommit ?? 'no error');
  const concluded = await api('POST', '/commit', { ...repoBody, message: 'test: conclude merge', allowSequencer: true });
  check('commit with allowSequencer concludes the merge', concluded.action === 'committed', JSON.stringify(concluded));
  check('the merge commit has two parents', sh(repo, 'log', '-1', '--pretty=%p').trim().split(/\s+/).filter(Boolean).length === 2);

  sh(repo, 'switch', '-q', '-c', 'smoke-conflict-2');
  await writeFile(join(repo, 'readme.txt'), 'second branch side\n', 'utf8');
  sh(repo, 'commit', '-q', '-am', 'test: second conflict side');
  sh(repo, 'switch', '-q', baseBranch);
  await writeFile(join(repo, 'readme.txt'), 'second main side\n', 'utf8');
  sh(repo, 'commit', '-q', '-am', 'test: second main side');
  try {
    sh(repo, 'merge', 'smoke-conflict-2');
  } catch {
    // expected
  }
  const aborted = await api('POST', '/sequencer', { ...repoBody, action: 'abort' });
  check('sequencer abort cleans the operation up', aborted.ok === true && aborted.action === 'aborted', JSON.stringify(aborted));
  state = await api('GET', '/state');
  repoRow = state.workspaces[0]?.repos?.[0];
  check('abort leaves no operation in progress', repoRow?.sequencer === null, JSON.stringify(repoRow?.sequencer));

  // ── workspace that is itself the repository ───────────────────────────────
  await api('POST', '/managed', {
    workspaces: [
      { id: 'demo', path: workspace, title: 'demo' },
      { id: 'root', path: rootRepo, title: 'root-repo' },
    ],
  });
  const selfBranches = await api('POST', '/branches', { workspaceId: 'root', repo: rootRepo });
  check('a workspace that is itself a repo is accepted', selfBranches.ok === true, JSON.stringify(selfBranches));
  await api('POST', '/stage', { workspaceId: 'root', repo: rootRepo, paths: ['root.txt'] });
  const selfCommit = await api('POST', '/commit', { workspaceId: 'root', repo: rootRepo, message: 'test: self repo commit' });
  check('commit works when the repo is the workspace root', selfCommit.action === 'committed', JSON.stringify(selfCommit));

  // ── single-card refresh ──────────────────────────────────────────────────
  const oneCard = await api('POST', '/repo-state', repoBody);
  check('POST /api/repo-state returns one card in the /state row shape',
    oneCard.row?.path === repo && oneCard.row.repo === 'demo'
    && Array.isArray(oneCard.row.groups?.changes) && Array.isArray(oneCard.row.groups?.staged),
    JSON.stringify(oneCard).slice(0, 200));

  // ── card-level hiding + managed-only entries ──────────────────────────────
  const hidden = await api('POST', '/hidden-repos', { workspaceId: 'root', repo: rootRepo, hidden: true });
  check('hide records the repository scope path', hidden.hiddenRepos.length === 1
    && hidden.hiddenRepos[0].toLowerCase() === realpathSync(rootRepo).toLowerCase(), JSON.stringify(hidden.hiddenRepos));

  state = await api('GET', '/state');
  let visible = state.workspaces.flatMap((workspace) => workspace.repos ?? []);
  check('a hidden card is not rendered', visible.length === 1 && visible[0].repo === 'demo', JSON.stringify(visible.map((repo) => repo.repo)));

  const hiddenRow = await api('POST', '/repo-state', { workspaceId: 'root', repo: rootRepo });
  check('a hidden card reads back as null instead of leaking through',
    hiddenRow.row === null && hiddenRow.hidden === true, JSON.stringify(hiddenRow));

  const hiddenFetch = await api('POST', '/fetch', {});
  check('a hidden repo is not fetched by the batch path', hiddenFetch.fetched === 1 && hiddenFetch.failed === 0, JSON.stringify(hiddenFetch));

  const restoredHidden = await api('POST', '/hidden-repos', { path: hidden.hiddenRepos[0], hidden: false });
  check('restore clears the hidden entry', restoredHidden.hiddenRepos.length === 0, JSON.stringify(restoredHidden));
  state = await api('GET', '/state');
  visible = state.workspaces.flatMap((workspace) => workspace.repos ?? []);
  check('the restored card is rendered again', visible.length === 2, JSON.stringify(visible.map((repo) => repo.repo)));

  // ── diagnostics sink ─────────────────────────────────────────────────────
  const perf = await api('POST', '/perf', {
    enabled: true,
    spans: { 'entry:state': { count: 1, p50: 12, p95: 12, max: 12 } },
    longTasks: { count: 0, max: 0, last: [] },
  });
  check('POST /api/perf saves a report next to managed.json',
    existsSync(perf.path) && perf.path.endsWith('perf-report.json'), JSON.stringify(perf));
  const savedReport = JSON.parse(await readFile(perf.path, 'utf8'));
  check('the saved report keeps the spans and a savedAt stamp',
    savedReport.spans['entry:state'].p95 === 12 && typeof savedReport.savedAt === 'string',
    JSON.stringify(savedReport).slice(0, 160));

  const ghostPath = join(workspace, 'ghost-workspace');
  await writeFile(join(home, 'workaround-git', 'managed.json'), JSON.stringify({
    version: 2,
    workspaces: [
      { id: 'demo', path: workspace, title: 'demo', addedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'ghost', path: ghostPath, title: 'ghost', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    hiddenRepos: [],
  }), 'utf8');
  const keptGhost = await api('POST', '/managed', {
    workspaces: [
      { id: 'demo', path: workspace, title: 'demo' },
      { id: 'ghost', path: ghostPath, title: 'ghost' },
    ],
  });
  const keptDemo = keptGhost.managed.workspaces.find((entry) => entry.id === 'demo');
  check('a managed workspace dsh no longer lists is kept on save', keptGhost.managed.workspaces.some((entry) => entry.id === 'ghost'), JSON.stringify(keptGhost.managed.workspaces));
  check('an existing entry keeps its addedAt across a save', keptDemo?.addedAt === '2026-01-01T00:00:00.000Z', JSON.stringify(keptDemo));
  const droppedGhost = await api('POST', '/managed', { workspaces: [{ id: 'demo', path: workspace }] });
  check('omitting the managed-only entry removes it', !droppedGhost.managed.workspaces.some((entry) => entry.id === 'ghost'), JSON.stringify(droppedGhost.managed.workspaces));
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
  await rm(rootRepo, { recursive: true, force: true });
}

console.log(failures === 0 ? '\npanel smoke: all checks passed' : `\npanel smoke: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
