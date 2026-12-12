/**
 * HTTP surface for the panel.
 *
 * Mounted as one prefix route (`/workaround-git`) on the host web server; the
 * client half talks to it with same-origin fetch. Every request passes
 * Connection's trust fence first ({@link refuseUntrusted}), because these routes
 * expose workspace paths and mutate git on the user's behalf — a page open in
 * the same browser must not be able to reach them.
 *
 * Mutations are confined to managed workspaces: a request names a workspace id
 * and a repo path, and the path is re-validated against that workspace root
 * before git runs, so the browser can never turn this into "run git anywhere
 * on disk".
 */
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { AUTOSYNC_MINUTES, mergeManagedSelection, normalizeAutoSync, pathKey, readManaged, writeAutoSync, writeManaged, writePerfReport } from './store.mjs';
import { listWorkspaces, rawWorkspaces } from './workspaces.mjs';
import { invalidateDiscoveryCache, managedWorkspacesState, repoRowFromSnapshot, repoScopeKey, surveyWorkspace } from './state.mjs';
import { createPanelCache } from './panel-cache.mjs';
import { suggestMessage } from './suggest.mjs';
import { getAutosyncJob, noteRemoteFetch, startAutosync } from './autosync.mjs';
import {
  addIgnoreRule,
  commitRepo,
  discardPaths,
  fetchRepos,
  listBranches,
  mapLimit,
  openTerminal,
  openWithSystem,
  pushRepo,
  repoDiff,
  repoHistory,
  repoLabel,
  repoRootAt,
  repoSnapshot,
  repoStatus,
  resolveConflict,
  sequencerAction,
  stagePaths,
  stashPaths,
  switchBranch,
  syncRepo,
  unstagePaths,
} from './git.mjs';

export const API_PREFIX = '/workaround-git';
const MAX_BODY_BYTES = 1024 * 1024;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/** Read one optional host service without letting a missing one throw. */
function serviceOf(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Connection's trust fence for every route under this prefix.
 *
 * The panel is a same-origin client plugin, so a request that clears this check
 * came from the DSH page the user already authenticated. Without it any page
 * open in that browser can read workspace paths through this API and drive git
 * mutations: `ctx.connection.requestRejection` is the host's Host/Origin fence
 * (which defeats DNS rebinding and cross-site calls) plus its browser-auth
 * cookie (which an unrelated origin cannot present).
 *
 * This is the DSH < 0.3 fence. On 0.3+ WebServer admits the request before the
 * handler runs (source checks plus the route's `auth: 'required'`), so the
 * handler is mounted with `fencedByRoute: true` and never reaches this check.
 * Fails closed either way: a host with neither fence gets a 503, not an open
 * git API — the alternative is git writes reachable by an anonymous caller.
 *
 * @returns true when the response was already written and the caller must stop.
 */
function refuseUntrusted(ctx, req, res) {
  const connection = serviceOf(ctx, 'connection');
  if (typeof connection?.requestRejection !== 'function') {
    json(res, 503, {
      ok: false,
      error: {
        code: 'access-check-unavailable',
        message: 'the host exposes no connection service, so this API cannot verify callers — '
          + 'reload the plugin inside a DSH web host that serves ctx.connection',
      },
    });
    return true;
  }

  const rejection = connection.requestRejection(req);
  if (rejection === undefined) return false;

  json(res, rejection, {
    ok: false,
    error: rejection === 401
      ? { code: 'unauthorized', message: 'this API needs the browser session of the running DSH app — open the panel from inside dsh' }
      : { code: 'forbidden', message: 'the request came from another origin, not this DSH app' },
  });
  return true;
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'body-too-large', 'request body exceeds 1 MiB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) { resolvePromise({}); return; }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApiError(400, 'bad-json', 'request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function findWorkspace(workspaceId) {
  const managed = await readManaged();
  const workspace = managed.workspaces.find((entry) => entry.id === workspaceId || entry.path === workspaceId);
  if (!workspace) throw new ApiError(409, 'workspace-not-managed', `workspace ${workspaceId} is not managed by this panel`);
  return workspace;
}

/**
 * Resolve a repo path inside a managed workspace. Accepts an absolute or
 * workspace-relative path; anything that escapes the workspace is refused.
 */
async function findRepo(workspace, requested) {
  if (typeof requested !== 'string' || requested.trim() === '') {
    throw new ApiError(400, 'repo-missing', 'repo path is required');
  }
  const root = resolve(workspace.path);
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(root, requested);
  const rel = relative(root, candidate);
  // `rel === ''` means the workspace root itself is the repository — a very
  // common layout (one project per workspace). It must be accepted; only paths
  // that escape the workspace are refused.
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ApiError(403, 'repo-outside-workspace', 'repo must be inside the managed workspace');
  }
  if (!withinCanonical(root, candidate)) {
    throw new ApiError(403, 'repo-outside-workspace', 'repo resolves outside the managed workspace (symlink or junction)');
  }
  // A module directory inside a repository is a valid scope, so the check is
  // "does a work tree contain this path", not "does this path have .git".
  if ((await repoRootAt(candidate)) === null) {
    throw new ApiError(404, 'not-a-repo', `${candidate} is not inside a git work tree`);
  }
  return candidate;
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Canonicalize the deepest existing ancestor and re-attach the rest.
 *
 * Lexical containment alone is not enough on Windows: a junction inside a
 * managed workspace can point at a repository elsewhere on disk, and `resolve`
 * does not follow it. Every mutating request is checked against this so the
 * browser still cannot turn the panel into "run git anywhere".
 */
function canonicalExisting(path) {
  let current = resolve(path);
  let suffix = '';
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = realpathSync(current);
      return suffix === '' ? real : join(real, suffix);
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      suffix = suffix === '' ? basename(current) : join(basename(current), suffix);
      current = parent;
    }
  }
  return resolve(path);
}

function withinCanonical(rootPath, candidatePath) {
  const root = canonicalExisting(rootPath);
  const candidate = canonicalExisting(candidatePath);
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * One card per (repository, scope); pull / push fold the scopes of one
 * repository together so a parent workspace and a module workspace of the same
 * repository are not fetched or pushed twice.
 *
 * Exported for the periodic scheduler: it resolves the same managed references
 * and must not probe, fetch or run the pipeline twice for one repository.
 */
export function dedupeRefs(refs, { perRepository = false } = {}) {
  const chosen = new Map();
  for (const ref of refs) {
    const repoRoot = canonicalPath(ref.repoRoot ?? ref.repoPath);
    const key = perRepository ? repoRoot : repoScopeKey(repoRoot, ref.repoPath);
    const existing = chosen.get(key);
    if (existing === undefined) {
      chosen.set(key, ref);
      continue;
    }
    // Prefer the whole-repository scope for network work.
    if (perRepository && canonicalPath(ref.repoPath) === repoRoot && canonicalPath(existing.repoPath) !== repoRoot) {
      chosen.set(key, ref);
    }
  }
  return [...chosen.values()];
}

/** Every repository scope of every managed workspace, with the root it belongs to. */
export async function managedRepoRefs() {
  const managed = await readManaged();
  // A card the user hid from the panel must not be fetched, committed, pushed
  // or drafted for by the batch bar either: hiding is a panel preference, but
  // every bulk path has to agree with what the panel shows.
  const hidden = new Set(managed.hiddenRepos.map(canonicalPath));
  const refs = [];
  for (const entry of managed.workspaces) {
    // The same cached survey the panel uses: a `rev-parse` per repository just
    // to learn its work-tree root cost 13 spawns on every fetch / batch / tick.
    const survey = await surveyWorkspace(entry.path, { maxDepth: 2 });
    for (const repoPath of survey.repos) {
      if (hidden.has(canonicalPath(repoPath))) continue;
      const own = canonicalPath(repoPath) === canonicalPath(entry.path);
      refs.push({
        workspacePath: entry.path,
        repoPath,
        repoRoot: own ? (survey.selfRoot ?? repoPath) : repoPath,
        label: repoLabel(repoPath, entry.path),
      });
    }
  }
  return refs;
}

/**
 * The periodic-sync block the panel renders.
 *
 * The persisted file decides `enabled` / `minutes` (that is what the next tick
 * will read), while the live scheduler explains what happened: when it last
 * ran, when it will run next, and why it paused itself. With no scheduler
 * mounted — headless host, tests — the block still answers the two settings.
 */
function autoSyncPayload(managed, schedule) {
  const settings = normalizeAutoSync(managed?.autoSync);
  const live = typeof schedule?.state === 'function' ? schedule.state() : null;
  return {
    enabled: settings.enabled,
    minutes: settings.minutes,
    lastRun: live?.lastRun ?? null,
    nextRunAt: live?.nextRunAt ?? null,
    pausedReason: live?.pausedReason ?? null,
    running: live?.running === true,
  };
}

/**
 * Resolve a file path inside a repo (and therefore inside the workspace).
 * Absolute or repo-relative input both work; anything that escapes is refused.
 */
async function findTarget(workspace, repoPath, requested, { mustExist = false } = {}) {
  if (typeof requested !== 'string' || requested.trim() === '') {
    throw new ApiError(400, 'path-missing', 'path is required');
  }
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(repoPath, requested);
  const rel = relative(repoPath, candidate);
  const workspaceRel = relative(resolve(workspace.path), candidate);
  if (isAbsolute(rel) || rel.startsWith('..') || workspaceRel.startsWith('..') || isAbsolute(workspaceRel)) {
    throw new ApiError(403, 'path-outside-repo', 'path must be inside the repository');
  }
  // Check the parent, not the leaf: a symlinked *file* is legitimate git
  // content, a junctioned *directory* escapes the repository.
  if (rel !== '' && !withinCanonical(repoPath, dirname(candidate))) {
    throw new ApiError(403, 'path-outside-repo', 'path resolves outside the repository (symlink or junction)');
  }
  if (rel === '') {
    // The repository root itself is only useful for "reveal in file manager".
    return { absolute: repoPath, relative: '.' };
  }
  if (mustExist && !existsSync(candidate)) {
    throw new ApiError(404, 'path-not-found', `${rel} does not exist`);
  }
  return { absolute: candidate, relative: rel.replace(/\\/g, '/') };
}

function workspacePayload(workspace, entry) {
  return {
    ...workspace,
    managed: entry !== undefined,
  };
}

/**
 * Identity of one panel selection: the managed workspaces (id, path, title) and
 * the hidden cards. The state cache is keyed by this, so adding, removing or
 * renaming a workspace is a cache miss instead of a stale card for a workspace
 * the user just removed.
 */
function selectionKey(managed) {
  const workspaces = (managed?.workspaces ?? [])
    .map((entry) => `${entry.id ?? ''}\u0000${pathKey(entry.path)}\u0000${entry.title ?? ''}`)
    .sort();
  const hidden = (managed?.hiddenRepos ?? []).map((path) => pathKey(path)).sort();
  return `${workspaces.join('\u0001')}\u0002${hidden.join('\u0001')}`;
}

/**
 * POST routes that change nothing on disk. Every other POST invalidates the
 * cached state before it runs, so the next read reflects the action.
 */
const READ_ONLY_POSTS = new Set([
  '/api/repo-state',
  '/api/diff',
  '/api/history',
  '/api/branches',
  '/api/terminal',
  '/api/open',
  '/api/perf',
  '/api/suggest',
  '/api/autosync-config',
]);

async function handle(ctx, req, res, pathname, url, schedule = null, cache = null) {
  const method = (req.method ?? 'GET').toUpperCase();

  // A mutation makes the cached panel read a lie; drop it before the route runs.
  if (method !== 'GET' && !READ_ONLY_POSTS.has(pathname)) cache?.invalidate?.();

  if (pathname === '/api/health' && method === 'GET') {
    json(res, 200, { ok: true, data: { plugin: 'dsh-workaround-git', api: 1 } });
    return;
  }

  if (pathname === '/api/workspaces' && method === 'GET') {
    const refresh = url.searchParams.get('refresh') === '1';
    const [all, managed] = await Promise.all([listWorkspaces(ctx, { refresh }), readManaged()]);
    const managedByPath = new Map(managed.workspaces.map((entry) => [entry.path, entry]));
    json(res, 200, {
      ok: true,
      data: {
        workspaces: all.map((workspace) => workspacePayload(workspace, managedByPath.get(workspace.path))),
        managed: managed.workspaces,
        hiddenRepos: managed.hiddenRepos,
      },
    });
    return;
  }

  if (pathname === '/api/managed' && method === 'GET') {
    json(res, 200, { ok: true, data: await readManaged() });
    return;
  }

  if (pathname === '/api/managed' && method === 'POST') {
    const body = await readBody(req);
    const requested = Array.isArray(body.workspaces) ? body.workspaces : [];
    const [all, existing] = await Promise.all([listWorkspaces(ctx), readManaged()]);
    // Merge, never blind-replace: already-managed entries keep their identity,
    // `addedAt` and any card-level exclusions, while a new entry is still
    // validated against what dsh actually lists on this machine.
    const merged = mergeManagedSelection({ managed: existing.workspaces, discovered: all, requested });
    const saved = await writeManaged(merged.workspaces, { hiddenRepos: existing.hiddenRepos });
    // A different selection can change which workspace owns a repository card,
    // so the cached surveys are no longer trustworthy.
    invalidateDiscoveryCache();
    json(res, 200, { ok: true, data: { managed: saved, rejected: merged.rejected } });
    return;
  }

  if (pathname === '/api/perf' && method === 'POST') {
    // Diagnostics sink for the panel's 性能 button: one JSON file in the plugin
    // store directory, never inside a repository. Bounded by MAX_BODY_BYTES and
    // ignored by every other route — nothing reads it back at runtime.
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ApiError(400, 'report-missing', 'a JSON object report is required');
    }
    json(res, 200, { ok: true, data: await writePerfReport(body) });
    return;
  }

  if (pathname === '/api/hidden-repos' && method === 'POST') {
    // Card-level removal: hide one repository card (the panel's card identity is
    // the repository *scope* path), or restore one. Neither direction runs a
    // writing git command; hiding is only a managed.json preference.
    const body = await readBody(req);
    const managed = await readManaged();
    let hiddenRepos;
    if (body.hidden === false) {
      const requested = typeof body.path === 'string' ? body.path.trim() : '';
      if (requested === '') throw new ApiError(400, 'path-missing', 'path is required');
      const target = canonicalPath(requested);
      hiddenRepos = managed.hiddenRepos.filter((path) => canonicalPath(path) !== target);
    } else {
      const workspace = managed.workspaces.find((entry) => entry.id === body.workspaceId || entry.path === body.workspaceId);
      if (!workspace) {
        throw new ApiError(409, 'workspace-not-managed', `workspace ${body.workspaceId} is not managed by this panel`);
      }
      const repoPath = await findRepo(workspace, body.repo);
      const target = canonicalPath(repoPath);
      hiddenRepos = managed.hiddenRepos.some((path) => canonicalPath(path) === target)
        ? managed.hiddenRepos
        : [...managed.hiddenRepos, target];
    }
    const saved = await writeManaged(managed.workspaces, { hiddenRepos });
    json(res, 200, { ok: true, data: { hiddenRepos: saved.hiddenRepos } });
    return;
  }

  if (pathname === '/api/state' && method === 'GET') {
    const managed = await readManaged();
    // Workspace ids and titles are refreshed from dsh's own registry, which is a
    // cheap read: probing each workspace with git belongs to the picker
    // (`/api/workspaces`), not to every state poll.
    const knownWorkspaces = await rawWorkspaces(ctx);
    const byPath = new Map(knownWorkspaces.map((workspace) => [workspace.path, workspace]));
    const workspaces = managed.workspaces.map((entry) => {
      const known = byPath.get(entry.path);
      return { id: known?.id ?? entry.id, path: entry.path, title: known?.title || entry.title || '' };
    });

    // Entry read contract: answer from cache at once, revalidate in the
    // background; `?wait=1` (the 刷新 button, after a fetch) waits for the new
    // read, and `?since=` makes the 10 s poll cost one small response.
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === null ? undefined : Number(sinceParam);
    const refresh = url.searchParams.get('refresh') === '1';
    const result = await (cache ?? createPanelCache()).read({
      key: selectionKey(managed),
      since,
      wait: url.searchParams.get('wait') === '1',
      force: refresh,
      // `refresh=1` is the user asking for the truth: re-walk the workspaces
      // instead of answering from the one-minute discovery cache.
      loader: () => managedWorkspacesState(workspaces, { hiddenRepos: managed.hiddenRepos, fresh: refresh }),
    });

    if (result.unchanged === true) {
      json(res, 200, { ok: true, data: { unchanged: true, generatedAt: result.generatedAt } });
      return;
    }
    json(res, 200, {
      ok: true,
      data: {
        workspaces: result.data ?? [],
        autoSync: autoSyncPayload(managed, schedule),
        generatedAt: result.generatedAt,
        stale: result.stale === true,
        refreshing: result.refreshing === true,
      },
    });
    return;
  }

  if (pathname === '/api/repo-state' && method === 'POST') {
    // One card after an action. The panel replaces that row instead of
    // re-reading every workspace, which was 136 ms of a 183 ms stage click.
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const managed = await readManaged();
    const hidden = managed.hiddenRepos.some((path) => canonicalPath(path) === canonicalPath(repoPath));
    if (hidden) {
      json(res, 200, { ok: true, data: { row: null, hidden: true } });
      return;
    }
    const snapshot = await repoSnapshot(repoPath, { root: workspace.path });
    json(res, 200, { ok: true, data: { row: repoRowFromSnapshot(snapshot, repoPath), hidden: false } });
    return;
  }

  if (pathname === '/api/stage' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const paths = Array.isArray(body.paths) ? body.paths : [];
    for (const requested of paths) await findTarget(workspace, repoPath, requested);
    const result = await stagePaths(repoPath, paths);
    if (!result.ok) throw new ApiError(500, 'stage-failed', result.error ?? 'stage failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/unstage' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const paths = Array.isArray(body.paths) ? body.paths : [];
    for (const requested of paths) await findTarget(workspace, repoPath, requested);
    const result = await unstagePaths(repoPath, paths);
    if (!result.ok) throw new ApiError(500, 'unstage-failed', result.error ?? 'unstage failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/discard' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const paths = Array.isArray(body.paths) ? body.paths.filter((item) => typeof item === 'string' && item !== '') : [];
    if (paths.length === 0) throw new ApiError(400, 'paths-missing', 'paths are required');
    for (const requested of paths) await findTarget(workspace, repoPath, requested);
    json(res, 200, { ok: true, data: await discardPaths(repoPath, paths) });
    return;
  }

  if (pathname === '/api/ignore' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const target = await findTarget(workspace, repoPath, body.path);
    const mode = body.mode === 'ext' || body.mode === 'dir' ? body.mode : 'file';
    const result = await addIgnoreRule(repoPath, target.relative, mode);
    if (!result.ok) throw new ApiError(500, 'ignore-failed', result.error ?? 'ignore failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/open' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const target = await findTarget(workspace, repoPath, body.path, { mustExist: true });
    const mode = body.mode === 'reveal' ? 'reveal' : 'file';
    const result = await openWithSystem(target.absolute, mode);
    if (!result.ok) throw new ApiError(500, 'open-failed', result.error ?? 'open failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/terminal' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const result = await openTerminal(repoPath);
    if (!result.ok) throw new ApiError(500, 'terminal-failed', result.error ?? 'terminal failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/diff' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const target = await findTarget(workspace, repoPath, body.path);
    const result = await repoDiff(repoPath, target.relative, { staged: body.staged === true });
    if (!result.ok) throw new ApiError(500, 'diff-failed', result.error ?? 'diff failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/history' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const target = await findTarget(workspace, repoPath, body.path);
    const result = await repoHistory(repoPath, target.relative);
    if (!result.ok) throw new ApiError(500, 'history-failed', result.error ?? 'history failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/resolve' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const target = await findTarget(workspace, repoPath, body.path);
    const strategy = body.strategy === 'ours' || body.strategy === 'theirs' ? body.strategy : 'stage';
    const result = await resolveConflict(repoPath, target.relative, strategy);
    if (!result.ok) {
      throw new ApiError(result.action === 'not-conflicted' ? 409 : 500, result.action ?? 'resolve-failed', result.error ?? 'resolve failed');
    }
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/sequencer' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const action = body.action === 'continue' ? 'continue' : 'abort';
    const result = await sequencerAction(repoPath, action, { message: typeof body.message === 'string' ? body.message : '' });
    if (!result.ok) {
      throw new ApiError(result.action === 'no-sequencer' ? 409 : 500, result.action ?? 'sequencer-failed', result.error ?? 'sequencer action failed');
    }
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/stash' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const paths = Array.isArray(body.paths) ? body.paths : [];
    for (const requested of paths) await findTarget(workspace, repoPath, requested);
    const result = await stashPaths(repoPath, paths);
    if (!result.ok) throw new ApiError(500, 'stash-failed', result.error ?? 'stash failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/branches' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const result = await listBranches(repoPath);
    if (!result.ok) throw new ApiError(500, 'branches-failed', result.error ?? 'branches failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/branch-switch' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const result = await switchBranch(repoPath, body.branch);
    if (!result.ok) throw new ApiError(500, 'switch-failed', result.error ?? 'switch failed');
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/fetch' && method === 'POST') {
    const body = await readBody(req);
    let targets;
    if (typeof body.repo === 'string' && body.repo !== '') {
      const workspace = await findWorkspace(body.workspaceId);
      targets = [await findRepo(workspace, body.repo)];
    } else {
      targets = dedupeRefs(await managedRepoRefs(), { perRepository: true }).map((ref) => ref.repoPath);
    }
    const { rows } = await fetchRepos(targets, { concurrency: 6 });
    // A clean sweep keeps one-click sync from fetching every repo a second time
    // moments later; a partial failure means some refs are stale, so no note.
    if (rows.every((row) => row.ok)) noteRemoteFetch();
    json(res, 200, {
      ok: true,
      data: {
        results: rows,
        fetched: rows.filter((row) => row.ok).length,
        failed: rows.filter((row) => !row.ok).length,
      },
    });
    return;
  }

  if (pathname === '/api/batch' && method === 'POST') {
    const body = await readBody(req);
    const action = body.action;
    if (action !== 'pull' && action !== 'push' && action !== 'suggest' && action !== 'commit') {
      throw new ApiError(400, 'bad-action', "action must be 'pull', 'push', 'suggest' or 'commit'");
    }
    const refs = dedupeRefs(await managedRepoRefs(), {
      perRepository: action === 'pull' || action === 'push',
    });
    const concurrency = action === 'suggest' ? 2 : 4;

    if (action === 'commit') {
      // Stage every pending change in the scope, then commit it with the
      // message the card currently holds. A repo without a message is skipped,
      // never committed with someone else's text.
      const messages = body.messages && typeof body.messages === 'object' && !Array.isArray(body.messages)
        ? body.messages
        : {};
      const known = new Set(refs.map((ref) => resolve(ref.repoPath)));
      const unknownKeys = Object.keys(messages).filter((key) => !known.has(resolve(key)));
      const rows = await mapLimit(refs, 2, async (ref) => {
        const row = { workspace: ref.workspacePath, repo: ref.repoPath, repoPath: ref.repoPath, label: ref.label };
        const message = typeof messages[ref.repoPath] === 'string' ? messages[ref.repoPath].trim() : '';
        const status = await repoStatus(ref.repoPath, { root: ref.workspacePath });
        if (!status.ok) return { ...row, ok: false, skipped: false, committed: false, action: 'status-failed', error: status.error };
        const pending = (status.staged ?? 0) + (status.modified ?? 0) + (status.untracked ?? 0) + (status.conflicted ?? 0);
        if (pending === 0) {
          // Nothing to commit: neither a success nor an actionable skip.
          return { ...row, ok: true, skipped: false, clean: true, committed: false, action: 'nothing-to-commit' };
        }
        if (message === '') {
          return { ...row, ok: true, skipped: true, committed: false, action: 'skipped', error: 'no commit message' };
        }
        if (status.conflicted > 0) {
          return { ...row, ok: true, skipped: true, committed: false, action: 'skipped', error: 'merge conflicts' };
        }
        const staged = await stagePaths(ref.repoPath, []);
        if (!staged.ok) return { ...row, ok: false, skipped: false, committed: false, action: 'stage-failed', error: staged.error };
        const result = await commitRepo(ref.repoPath, message, { root: ref.workspacePath, addAll: false });
        return {
          ...row,
          ok: result.ok !== false,
          skipped: result.action === 'nothing-to-commit',
          committed: result.ok !== false && result.action === 'committed',
          action: result.action ?? null,
          commit: result.commit ?? null,
          error: result.error ?? null,
        };
      });
      json(res, 200, {
        ok: true,
        data: {
          action,
          results: rows,
          okCount: rows.filter((row) => row.committed).length,
          skippedCount: rows.filter((row) => row.skipped).length,
          failedCount: rows.filter((row) => !row.ok).length,
          unknownKeys,
        },
      });
      return;
    }
    const rows = await mapLimit(refs, concurrency, async (ref) => {
      if (action === 'suggest') {
        const result = await suggestMessage(ctx, ref.repoPath, { root: ref.workspacePath });
        return result.ok
          ? {
            workspace: ref.workspacePath,
            repo: ref.repoPath,
            label: ref.label,
            ok: true,
            message: result.message,
            model: result.model,
            truncated: result.truncated === true,
          }
          : {
            workspace: ref.workspacePath,
            repo: ref.repoPath,
            label: ref.label,
            ok: false,
            error: result.error.message,
            code: result.error.code,
          };
      }
      const result = action === 'pull'
        ? await syncRepo(ref.repoPath, { root: ref.workspacePath })
        : await pushRepo(ref.repoPath, { root: ref.workspacePath });
      return {
        workspace: ref.workspacePath,
        repo: ref.repoPath,
        label: ref.label,
        ok: result.ok !== false,
        skipped: result.action === 'skipped',
        action: result.action ?? null,
        error: result.error ?? null,
      };
    });
    json(res, 200, {
      ok: true,
      data: {
        action,
        results: rows,
        okCount: rows.filter((row) => row.ok && !row.skipped).length,
        skippedCount: rows.filter((row) => row.skipped).length,
        failedCount: rows.filter((row) => !row.ok).length,
      },
    });
    return;
  }

  if (pathname === '/api/autosync-config' && method === 'GET') {
    json(res, 200, { ok: true, data: autoSyncPayload(await readManaged(), schedule) });
    return;
  }

  if (pathname === '/api/autosync-config' && method === 'POST') {
    // The gear popover writes here. Validate before writing: a silent fallback
    // would leave the panel showing an interval the timer never uses.
    const body = await readBody(req);
    const current = (await readManaged()).autoSync;
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new ApiError(400, 'enabled-invalid', 'enabled must be a boolean');
    }
    let minutes = current.minutes;
    if (body.minutes !== undefined) {
      const parsed = Number(body.minutes);
      if (!AUTOSYNC_MINUTES.includes(parsed)) {
        throw new ApiError(400, 'minutes-invalid', `minutes must be one of ${AUTOSYNC_MINUTES.join(', ')}`);
      }
      minutes = parsed;
    }
    const enabled = body.enabled === undefined ? current.enabled : body.enabled;
    const saved = await writeAutoSync({ enabled, minutes });
    // Apply now instead of waiting for the next tick: turning it off must stop
    // the armed timer, and turning it on must start counting from this click.
    await schedule?.reconfigure?.();
    json(res, 200, { ok: true, data: autoSyncPayload({ autoSync: saved }, schedule) });
    return;
  }

  if (pathname === '/api/autosync' && method === 'POST') {
    // One click starts ONE job for every managed repository: fetch -> draft +
    // commit -> rebase -> push, run in parallel waves. The reply is immediate;
    // the client polls `/api/autosync/<id>` for per-repo, per-stage progress.
    const refs = dedupeRefs(await managedRepoRefs(), { perRepository: true });
    const job = startAutosync(ctx, refs);
    json(res, 200, { ok: true, data: { jobId: job.id, total: job.total, reusedFetch: job.reusedFetch } });
    return;
  }

  if (pathname.startsWith('/api/autosync/') && method === 'GET') {
    const id = pathname.slice('/api/autosync/'.length);
    const job = getAutosyncJob(id);
    if (job === null) throw new ApiError(404, 'job-not-found', `no sync job ${id}`);
    json(res, 200, { ok: true, data: job });
    return;
  }

  if (pathname === '/api/suggest' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const result = await suggestMessage(ctx, repoPath, { root: workspace.path, signal: undefined });
    if (!result.ok) throw new ApiError(result.error.code === 'llm-unavailable' ? 503 : 502, result.error.code, result.error.message);
    json(res, 200, { ok: true, data: result });
    return;
  }

  if (pathname === '/api/commit' && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message === '') throw new ApiError(400, 'message-missing', 'commit message is required');
    // The panel only sets allowSequencer when the card explicitly says 「完成合并
    // 并提交」; every other commit must not silently conclude a merge/rebase.
    const result = await commitRepo(repoPath, message, {
      root: workspace.path,
      addAll: true,
      allowSequencer: body.allowSequencer === true,
    });
    if (!result.ok) {
      const blocked = result.action === 'sequencer-active' || result.action === 'conflict';
      throw new ApiError(blocked ? 409 : 500, result.action ?? 'commit-error', result.error ?? 'commit failed');
    }
    json(res, 200, { ok: true, data: result });
    return;
  }

  if ((pathname === '/api/sync' || pathname === '/api/push') && method === 'POST') {
    const body = await readBody(req);
    const workspace = await findWorkspace(body.workspaceId);
    const repoPath = await findRepo(workspace, body.repo);
    const result = pathname === '/api/sync'
      ? await syncRepo(repoPath, { root: workspace.path, dryRun: body.dryRun === true })
      : await pushRepo(repoPath, { root: workspace.path, dryRun: body.dryRun === true });
    if (result.ok === false && result.action !== 'skipped') {
      throw new ApiError(500, result.action ?? 'git-error', result.error ?? 'git operation failed');
    }
    json(res, 200, { ok: true, data: result });
    return;
  }

  throw new ApiError(404, 'not-found', `no route for ${method} ${pathname}`);
}

/** Build the request handler mounted at API_PREFIX. */
export function createApiHandler(ctx, { schedule = null, panelCache = null, fencedByRoute = false } = {}) {
  // One cache per mounted handler: the entry read is the expensive request, and
  // a second handler instance must not share a stale snapshot with this one.
  const cache = panelCache ?? createPanelCache({ logger: ctx?.logger });
  return async function handler(req, res) {
    // One gate in front of every route: the fence must run before the path is
    // parsed, so an untrusted caller never learns which routes exist.
    if (!fencedByRoute && refuseUntrusted(ctx, req, res)) return;

    let pathname = '/';
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
      pathname = url.pathname;
      if (pathname.startsWith(API_PREFIX)) pathname = pathname.slice(API_PREFIX.length) || '/';
    } catch {
      json(res, 400, { ok: false, error: { code: 'bad-url', message: 'malformed request URL' } });
      return;
    }
    try {
      await handle(ctx, req, res, pathname, url, schedule, cache);
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 500;
      const code = error instanceof ApiError ? error.code : 'internal-error';
      const message = error?.message ?? String(error);
      if (!(error instanceof ApiError)) ctx.logger?.warn?.(`[workaround-git] ${code}: ${message}`);
      json(res, status, { ok: false, error: { code, message } });
    }
  };
}
