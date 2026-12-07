/**
 * Panel state: one managed workspace flattened into per-repo rows.
 *
 * Reads only. Every repo row carries everything the panel renders — branch,
 * ahead/behind, dirt counters, the file-level change groups (staged / changes /
 * conflicts) and the last commit — so the client never has to issue a second
 * request per repo.
 *
 * A row's `path` is the *scope* git runs in: the repository root for a normal
 * workspace, or the module directory when the workspace is a subdirectory of a
 * repository. `repoRoot` is the work-tree root behind that scope.
 *
 * Three costs the entry read used to pay are gone here:
 *
 *   1. **The same repository snapshotted twice.** A workspace that contains a
 *      repository which is also managed on its own produced two snapshots and
 *      deduped afterwards. The claim is now decided before any snapshot.
 *   2. **A discovery walk and a `rev-parse` on every read.** The survey is
 *      cached for a minute; `?refresh=1` and a managed-selection change clear
 *      it.
 *   3. **A `rev-parse` per card.** The survey already knows where the root is
 *      and whether the workspace is a module scope, so the snapshot is handed
 *      `repoRoot` + `prefix` and skips that spawn.
 */
import { realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { mapLimit, repoSnapshot, surveyRepos } from './git.mjs';

const DEFAULT_DEPTH = 2;

/** How long one workspace's repository survey stays usable. */
const DISCOVERY_TTL_MS = 60_000;

/** canonical path -> `{ at, value }`; see `invalidateDiscoveryCache`. */
const discoveryCache = new Map();

/** Forget every cached survey: a managed-selection change or `?refresh=1`. */
export function invalidateDiscoveryCache() {
  discoveryCache.clear();
}

function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Identity of one rendered card: a repository *and* the scope it is viewed
 * from. Coexistence is a feature (the whole repo plus one module inside it),
 * while the same pair reached twice — a nested repository discovered under a
 * managed parent — is the duplicate that must collapse.
 */
export function repoScopeKey(repoRoot, scopePath) {
  return `${canonical(repoRoot || scopePath)}\u0000${canonical(scopePath)}`;
}

/**
 * Drop the cards the user hid from the panel.
 *
 * A card is identified by its *scope* path (`repo.path`): hiding a module
 * scope leaves the whole-repository card of the same repo alone, and hiding a
 * repository root hides it even when another managed workspace reaches the
 * same repository. Paths that no longer exist still compare through `resolve`,
 * so a hidden card whose folder disappeared stays hidden instead of throwing.
 */
export function filterHiddenRepos(rows, hiddenRepos = []) {
  const hidden = new Set();
  for (const path of Array.isArray(hiddenRepos) ? hiddenRepos : []) {
    if (typeof path !== 'string' || path.trim() === '') continue;
    hidden.add(canonical(path.trim()));
  }
  if (hidden.size === 0) return rows;
  return rows.filter((row) => !(typeof row?.path === 'string' && row.path !== '' && hidden.has(canonical(row.path))));
}

/**
 * Keep one row per (repository, scope) pair. The workspace whose own path is
 * the scope claims the pair, so `~/.dsh` (a repo that holds managed repos)
 * cannot render the same nested repository a second time.
 */
function dedupeScopedRows(entries) {
  const ordered = [...entries].sort((a, b) => Number(b.ownScope) - Number(a.ownScope));
  const keep = new Set();
  const seen = new Set();
  for (const { repo } of ordered) {
    const key = repoScopeKey(repo.repoRoot, repo.path);
    if (seen.has(key)) continue;
    seen.add(key);
    keep.add(repo);
  }
  return keep;
}

/**
 * Repositories under one managed workspace, cached briefly.
 *
 * The walk costs a `rev-parse` plus directory reads per workspace; the panel
 * asks for it on every read and the periodic scheduler asks for it on every
 * tick. A newly created repository appears within a minute, or immediately
 * through `fresh: true` (the 刷新 button).
 *
 * @param {string} root workspace path
 * @param {{maxDepth?: number, fresh?: boolean}} [options]
 * @returns {Promise<{selfRoot: string|null, repos: string[]}>}
 */
export async function surveyWorkspace(root, { maxDepth = DEFAULT_DEPTH, fresh = false } = {}) {
  const key = `${canonical(root)}\u0000${maxDepth}`;
  if (!fresh) {
    const hit = discoveryCache.get(key);
    if (hit !== undefined && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.value;
  }
  const survey = await surveyRepos(root, { maxDepth });
  const value = { selfRoot: survey.selfRoot, repos: survey.repos };
  discoveryCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * One card's payload from one repository snapshot.
 *
 * The only place this shape is built: `workspaceState` uses it for every card
 * on the panel's entry read, and `POST /api/repo-state` uses it to refresh a
 * single card after an action — the two paths cannot drift apart.
 */
export function repoRowFromSnapshot(snapshot, repoPath) {
  const groups = snapshot.groups ?? { staged: [], changes: [], conflicts: [] };
  const staged = groups.staged ?? [];
  const worktree = groups.changes ?? [];
  const conflicts = groups.conflicts ?? [];
  return {
    repo: snapshot.repo,
    path: snapshot.path,
    repoRoot: snapshot.repoRoot ?? resolve(repoPath),
    ok: snapshot.ok,
    error: snapshot.ok ? null : snapshot.error,
    branch: snapshot.branch ?? null,
    ahead: snapshot.ahead ?? null,
    behind: snapshot.behind ?? null,
    staged: snapshot.staged ?? 0,
    modified: snapshot.modified ?? 0,
    untracked: snapshot.untracked ?? 0,
    conflicted: snapshot.conflicted ?? 0,
    conflictPaths: snapshot.conflictPaths ?? [],
    /** 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null — an in-progress operation. */
    sequencer: snapshot.sequencer ?? null,
    dirty: snapshot.dirty ?? false,
    lastCommit: snapshot.lastCommit ?? null,
    remote: snapshot.remote ?? { name: null, url: null },
    groups: {
      staged,
      changes: worktree,
      conflicts,
    },
    totals: {
      staged: staged.length,
      changes: worktree.length,
      conflicts: conflicts.length,
    },
  };
}

/**
 * Snapshot hints for one discovered repository.
 *
 * The workspace's own path may be a module scope (the repository root is a
 * parent); every other repository the walk found is its own work-tree root.
 * `prefix` is what `status --porcelain=v2` paths must be translated by.
 */
function snapshotHints(repoPath, workspacePath, selfRoot) {
  if (canonical(repoPath) !== canonical(workspacePath) || selfRoot === null) {
    return { repoRoot: repoPath, prefix: '' };
  }
  return {
    repoRoot: selfRoot,
    prefix: relative(selfRoot, repoPath),
  };
}

/**
 * One workspace's rows: discover, drop repositories another managed workspace
 * owns, then snapshot what is left.
 */
async function workspaceRows(workspace, { maxDepth, concurrency, fresh, survey }) {
  const discovered = survey ?? await surveyWorkspace(workspace.path, { maxDepth, fresh });
  const own = canonical(workspace.path);
  const repos = await mapLimit(discovered.repos, concurrency, async (repoPath) => {
    const hints = snapshotHints(repoPath, workspace.path, discovered.selfRoot);
    return repoRowFromSnapshot(await repoSnapshot(repoPath, { root: workspace.path, ...hints }), repoPath);
  });
  return repos;
}

/** State for every managed workspace, in parallel. */
export async function managedWorkspacesState(workspaces, options = {}) {
  const { hiddenRepos = [], maxDepth = DEFAULT_DEPTH, concurrency = 8, fresh = false } = options;

  // Discovery first, in parallel: its `selfRoot` is what decides claims and
  // what lets the snapshot skip `git rev-parse`.
  const surveys = await Promise.all(workspaces.map(async (workspace) => {
    try {
      return { workspace, survey: await surveyWorkspace(workspace.path, { maxDepth, fresh }) };
    } catch (error) {
      return { workspace, error: error?.message ?? String(error) };
    }
  }));

  // A workspace whose own path is a repository root owns that card. Another
  // workspace that discovered the same repository skips it *before* the
  // snapshot instead of after (the old order paid for the duplicate read).
  const claimed = new Map();
  for (const entry of surveys) {
    if (entry.error !== undefined) continue;
    if (entry.survey.selfRoot !== null && canonical(entry.survey.selfRoot) === canonical(entry.workspace.path)) {
      claimed.set(canonical(entry.workspace.path), canonical(entry.workspace.path));
    }
  }

  const rows = await Promise.all(surveys.map(async (entry) => {
    const workspace = entry.workspace;
    if (entry.error !== undefined) {
      return {
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        repos: [],
        error: entry.error,
      };
    }
    const own = canonical(workspace.path);
    const kept = { selfRoot: entry.survey.selfRoot, repos: entry.survey.repos.filter((repoPath) => {
      const owner = claimed.get(canonical(repoPath));
      return owner === undefined || owner === own;
    }) };
    const repos = await workspaceRows(workspace, { maxDepth, concurrency, fresh, survey: kept });
    return {
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      repos,
    };
  }));

  const entries = [];
  for (const state of rows) {
    for (const repo of state.repos ?? []) {
      entries.push({ repo, ownScope: canonical(state.path) === canonical(repo.path) });
    }
  }
  const keep = dedupeScopedRows(entries);
  return rows.map((state) => ({
    ...state,
    repos: filterHiddenRepos((state.repos ?? []).filter((repo) => keep.has(repo)), hiddenRepos),
  }));
}

/** One workspace's state, with the same rules as the batch read. */
export async function workspaceState(workspace, options = {}) {
  const [state] = await managedWorkspacesState([workspace], options);
  return state;
}
