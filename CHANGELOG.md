# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.26.0] - 2026-12-14

### Added

- Plugin artwork: `icon.svg` is the selected "Stacked Repo Cards" variant, with
  two overlapping repository cards and a branch glyph on a 36 px canvas.
- The manifest exposes the artwork to DSH through top-level `icon`, the
  `./icon` export, and an `icon.svg` entry in `files[]`.

## [0.25.2] - 2026-12-14

### Fixed

- Card strip order now works on two dimensions: cards that need action
  (uncommitted changes, an in-progress sequencer, unpulled/unpushed commits, or
  a failed read) still come first, and within either group the repository with
  the newest last commit sits leftmost. Repositories without a valid commit
  timestamp come last in their group, and equal timestamps keep the configured
  workspace/repo order.
- `test/client-order.test.mjs` loads the client module in a VM and pins the
  comparator; `npm test` is 138 tests.

## [0.25.1] - 2026-12-14

### Fixed

- `package.json` carried a UTF-8 byte-order mark, which made the host loader fail
  with `Unexpected token "", "{\n  "name"… is not valid JSON` and left the panel
  showing 未运行 / 包不可用. The BOM came from a PowerShell `Set-Content -Encoding utf8`
  version bump in 0.25.0 and survived `npm publish` untouched.
- `test/manifest.test.mjs` asserts the manifest's first bytes are `{`, not a BOM, and
  that `files[]` still ships both halves — the parse-based check cannot catch this,
  because PowerShell's reader tolerates the BOM that Node's `JSON.parse` rejects.
- 0.25.0 on the registry is deprecated; install 0.25.1.

## [0.25.0] - 2026-12-14

### Added

- Panel header identity block at the bar's left edge: a branch glyph in a tinted tile, the panel
  name, and one summary line (`全部干净` / `N 个待提交，N 个可更新` / `正在同步…` / `远端检查失败`).
  Every action in that bar is right-aligned, so this corner was the only quiet space left; the
  header used to start with a bare spacer.
- The summary dot absorbs the three status chips that sat between the sync button and the ⋯ menu
  (`N 个仓库可更新`, `N 个仓库待提交`, `远端检查失败`). Same facts, one place, and the action cluster
  stays a single row at every pane width instead of being pushed apart around 960–1240 px.

### Changed

- Narrow panes keep the summary dot but drop the panel name and its divider: a status word beats a
  product name when the row has to fold.

## [0.24.0] - 2026-12-14

### Added

- Recency badge on the card's third line: a five-step meter plus a relative label
  (`刚刚` / `N 分钟前` / `N 小时前` / `N 天前` / `N 个月前` / `N 年前`). One block drops per
  bucket (1 h, 6 h, 1 d, 7 d, 30 d) and the ink fades from green to a cold grey, so a repository
  nobody has touched in weeks reads as faded before the number is parsed; the hover title carries
  the exact commit time. Light and dark palettes are separate CSS variables.
- `lastCommit.at` (committer epoch in seconds) from `lib/git.mjs`, so the panel formats the
  relative time itself instead of depending on git's locale or `format.relativeDate`.

## [0.23.9] - 2026-12-14

### Changed

- Install docs now point at the npm package (`dsh-workaround-git@latest`) instead of a pinned
  release tag, and the GitHub fallback uses the floating `#semver:*` spec, which resolves to the
  highest release tag on every install.
- Development section: the `link:` setup is scoped to a throwaway copy of the profile; the daily
  profile stays on the registry spec.

## [Unreleased]

### Added

- Client half (`lib/client.js`, no build step): left-sidebar entry (`sidebar.panellist`, order 45) plus a main-area page registered through `main`.
- First-run workspace picker: every dsh workspace classified as `git` / `contains` / `none`; the selection is stored in `$DSH_HOME/workaround-git/managed.json`.
- Workbench: one horizontal strip of vertical repo cards — four visible on a wide pane, extra cards scroll sideways (wheel, trackpad, ‹ › edge buttons); fixed-height card anatomy keeps the file list, message box and action buttons on one horizontal line per row.
- Per-repo panel actions: stage & AI-draft, commit, sync, push.
- VS Code-style card: commit box on top with a model button (✦) and a split commit / commit-and-push button, collapsible staged / changes / conflicts sections with per-file status, name, directory and line counts.
- File-level actions: per-row hover stage / unstage / discard (confirmation required), stage-all / unstage-all, stash, context menu with open file, reveal in file manager, copy path, copy relative path, add to `.gitignore` (file / extension / directory), view diff and file history.
- Unified diff drawer and file-history drawer; local branch menu using `git switch`.
- Each card shows its `origin` remote URL (fallback: first remote) in a small aligned line under the repository name; a URL that does not fit scrolls horizontally on hover without taking extra height.
- Opening the panel (and 刷新) fetches every managed repository; repos behind their upstream show an amber `↓N 可更新` badge plus a header count, while fetch failures surface as a small warning instead of blocking the panel.
- Per-card `↓` pull (fetch + ff-only) and `↑` push buttons left of the branch chip.
- Batch bar in the header: 批量拉取 / 批量推送 / 批量生成提交信息 across every managed repo; the result line reports success / skipped / failed counts, and batch-generated drafts fill each card's commit box.
- Per-card terminal button (`>_` right of the branch chip) and `POST /api/terminal`: opens Windows Terminal when installed, otherwise PowerShell, at the repository directory (`open -a Terminal` on macOS, `x-terminal-emulator` on Linux). The path is passed as the working directory / a single argv element, never interpolated into a shell string.
- AI commit-message drafts through dsh's own `llm` service, budgeted to 120 KB of diff and 45 s per call; the draft lands in the input box and is never auto-committed.
- HTTP API under `/workaround-git/api`; repo paths are confined to managed workspace roots.
- View toggle (grid / list) remembered in `localStorage` (`wg-view`).
- `scripts/smoke-panel.mjs` — end-to-end check of the API against a temp repo with a fake model.

### Changed

- Workspace grouping was removed from the workbench body; each card header carries the workspace name instead (hidden when it equals the repo label).
- The card structure now follows VS Code's source-control layout (commit box on top, staged / changes sections below); `/api/state` returns grouped changes and `/api/stage` / `/api/unstage` accept a `paths` list.

### Fixed

- Panel API was never mounted: `ctx.get('webServer')` during `apply()` misses the service because the Loader mounts entries concurrently, so `/workaround-git/*` fell through to the SPA fallback and the panel reported `HTTP 404: response is not JSON`. The route now mounts through `ctx.inject(['webServer'], …)`.
- The page rendered the empty workbench under the error banner when the API failed; it now shows a dedicated error state with a retry button.
- Cards now fill the available pane height instead of leaving a large blank area below them: the change list is the flexible block (min 140px) and the strip/grid stretch to the viewport.
- Per-file and per-repo actions failed with `repo must be inside the managed workspace` for workspaces that are themselves a git repository (the one-project-per-workspace layout): the guard treated the workspace root as an outside path. The root is now accepted; only paths that escape the workspace are refused.
- Open / "reveal in file manager" spawned with `windowsHide: true`, which also hid the Explorer window the user was supposed to see — the process started and exited normally, so the panel reported success while nothing appeared. Windows reveal now launches `explorer.exe /select,<path>` visibly, and opening a file uses `rundll32 url.dll,FileProtocolHandler` (no console flash).
- The per-card terminal button reported success while no terminal appeared: `spawn(powershell.exe, …, { detached: true })` sets `DETACHED_PROCESS` on Windows, so the shell ran without a console window. It now tries `wt.exe -d <repo>` first, then a hidden PowerShell launcher that opens `powershell -NoExit` through `Start-Process`; a launcher that exits non-zero falls through to the next candidate. `wt.exe` is also no longer detected with `existsSync` — the WindowsApps app-execution alias is not a normal file.

## [0.23.8] - 2026-12-14

### Changed

- Install instructions now pin a release tag
  (`github:Roshenn/dsh-workaround-git#v0.23.8`) and lead with the Plugins page or
  `dsh plugin add`; the local path install stays as the development path. The
  old `#v0.1.0` example pointed at a tag that never existed.
- `engines.dsh` gains the `<0.4.0-0` bound, so a future 0.4 release is refused
  instead of loading against a breaking API.

## [0.23.7] - 2026-12-13

### Changed

- The workbench is now a 2:1 split of the panel: the card board takes two
  thirds and the detail pane takes the bottom third in both modes, so the page
  is used to the bottom instead of ending in dead space. At 1169x896 the pane is
  234 px (28.9% of the window, matching the third the user boxed), the strip 466
  px and the cards 456 px; the leftover 174 px below the pane is gone.
- One height for the summary and the repository view means switching modes no
  longer resizes the pane either, and the pane keeps a `color-mix` surface tint
  one step off the card background so the reserved third does not read as empty
  page on the light theme (card and page are both `#fff` there).

## [0.23.6] - 2026-12-13

### Changed

- Repository facts (`路径` / `工作区` / `分支` / `远端` / `最近提交` / `同步`) are
  now one `label: value` row each instead of a label stacked over its value.
  The six facts used to need a 290 px column, which a short fixed-height pane
  could only show by scrolling; they now fit in ~176 px, so the fixed pane
  (`clamp(240px, 28%, 320px)`) shows every fact while the change list scrolls.
  Detail pane: 316/354 px (3/30 files, content-sized) -> 240 px for both.

## [0.23.5] - 2026-12-13

### Fixed

- The workspace summary pane jumped in height whenever the next repository had
  more changed files: the pane was still content-sized, so 3 files and 30 files
  produced different pane heights (316 px vs 354 px at 1169x896, and up to the
  45% cap on taller windows). The repository view now has one fixed height
  (`clamp(220px, 30%, 340px)`) and scrolls its change list inside; the summary
  keeps content sizing because its row count tracks the repository set, not the
  file count. Switching summary <-> repository resizes the pane once.

### Changed

- The summary counts moved onto the title row (`.wg-detail-chips`), dropping the
  `概览` caption line: summary pane 150 -> 120 px at the same viewport.

## [0.23.4] - 2026-12-13

### Changed

- The summary block now takes its spacing from a 4/8/12 scale instead of
  one-off values: header padding `9px` -> `8px` and title `12.5px` -> `12px`,
  body padding `10px/14px` -> `8px/12px`, section head `22px` -> `20px`,
  list rows `24px` -> `22px` (VS Code's dense tree rhythm).
- The `概览` caption no longer gets a line of its own; the label sits on the
  chips' baseline, so the summary saves a full text line without dropping the
  label. Summary pane: 176 -> 150 px at the same 1169x896 viewport (cards stay
  at 446 px).

## [0.23.3] - 2026-12-13

### Changed

- The workspace summary under the card board now sizes to its own content
  instead of taking 45% of the pane: `.wg-detail` is `flex: 0 1 auto` with a
  `45%` cap, and `.wg-strip-wrap` is capped at `58%` so the freed height does
  not turn into taller cards. A four-row summary no longer leaves a tall empty
  block under the board; a selected repository still expands the pane and its
  change list scrolls inside once it hits the cap. Same 1169x896 viewport with
  the same data: summary 354 -> 176 px, cards 423 -> 446 px, measured on a
  harness that loads the panel CSS unchanged.

## [0.23.2] - 2026-12-12

### Fixed

- The panel stopped opening after a DSH 0.3 upgrade: `mountApi` mounted the
  route only when `ctx.connection.requestRejection` existed, and DSH 0.3.0-rc.1
  no longer exposes that method anywhere in its installation. The check returned
  before `webServer.register`, so `/workaround-git/*` was never registered and
  the panel replaced the workbench with "面板 API 未挂载". The plugin now reads
  both fence shapes: DSH < 0.3 keeps the per-request check in the handler, while
  0.3+ declares `auth: 'required'` on the route, where WebServer admits the
  caller (Host/Origin source checks plus a live Peer) before the handler runs.
  A host with neither fence still mounts nothing and now logs why.
  `createApiHandler` gained `fencedByRoute` so a route-fenced host is not asked
  for the removed per-request fence.

## [0.23.1] - 2026-12-12

### Fixed

- `test/panel.test.mjs` compared the hinted and spawned repository paths as raw
  strings, which fails on macOS: `tmpdir()` reports `/var/folders/...` while
  `git` reports the canonical `/private/var/folders/...`, so one directory read
  as two. The assertion now compares real paths, so the suite is green there
  again (`npm test`: 134/134).

## [0.23.0] - 2026-12-09

### Changed

- The 管理工作区 control row (保存管理列表 / 全选可用 / 清空 / 返回面板) now sits at
  the top of the page, directly under the 管理工作区 title, instead of being the
  page footer (`lib/client.js`). The workspace list scrolls, so the footer put the
  primary action and the way back below the fold whenever a machine had more than
  a dozen workspaces. The row also wraps now (`flex-wrap`), so a narrow pane
  breaks it into two lines rather than pushing 返回面板 out of reach.

## [0.22.2] - 2026-12-07

### Changed

- The panel entry read spawns half the `git` processes it did: 37 instead of 73
  for 13 cards, and the warm read on this Windows machine fell from ~1.6 s to
  ~0.9 s. Three sources of waste are gone:
  - a repository that is also managed on its own is **claimed before the
    snapshot** by its own workspace instead of being read twice and deduped
    afterwards (`lib/state.mjs`);
  - the per-workspace repository survey is cached for a minute and cleared by
    `?refresh=1` or a managed-selection change, so the poll no longer re-walks
    every workspace;
  - a snapshot is handed the work-tree root and scope prefix the survey already
    knows, so it no longer spawns `git rev-parse` per card
    (`repoSnapshot(repo, { repoRoot, prefix })`).
- `managedRepoRefs` uses the same cached survey and derives `repoRoot` from it,
  removing one `rev-parse` per repository from every fetch / batch / periodic
  tick as well.

### Added

- `surveyRepos` in `lib/git.mjs` — the walk plus where the root sits
  (`selfRoot`), with `discoverRepos` kept as its paths-only wrapper;
  `resolveGitDir`, which reads `.git` (directory or `gitdir:` file) from disk.
- `surveyWorkspace` / `invalidateDiscoveryCache` in `lib/state.mjs`.
- `state.test.mjs`: the survey cache and fresh-path cases, plus a spawn-count
  regression guard for claim-before-snapshot; `panel.test.mjs`: hinted
  `repoSnapshot` answers exactly the same row as the `rev-parse` path, for a
  repository root and for a module scope.
- `docs/perf-baseline.md` §7 records the Windows before/after capture.

## [0.22.1] - 2026-12-07

### Added

- `lib/panel-cache.mjs`: `GET /api/state` is cached stale-while-revalidate. The
  read that costs the panel its whole entry (1.5–2.0 s and 73–91 `git`
  processes for 13 cards on this Windows machine) is answered from memory while
  fresh, answered immediately and revalidated behind the cards while stale, and
  waited on only when the caller asks. One refresh at a time: overlapping
  requests join the in-flight read instead of scanning the same repositories
  twice.
- The last read is written to `$DSH_HOME/workaround-git/panel-state.json` after
  every refresh and keyed by the managed selection, so the first open after a
  host restart paints the previous cards and revalidates; a changed selection is
  a cache miss, never a card for a workspace the user removed.
- `/api/state` now accepts `?wait=1` (wait for a fresh read), `?refresh=1`
  (ignore the cache) and `?since=<generatedAt>` (answer `{unchanged: true}` when
  nothing moved), and its payload carries `generatedAt` / `stale` /
  `refreshing`. Every non-read-only POST invalidates the cache before it runs.
- `test/panel-cache.test.mjs` (10 cases) and new `scripts/smoke-panel.mjs`
  assertions for the stamped cold read, the `unchanged` poll and the TTL reuse.

### Changed

- The panel reads `/state` without a full payload when nothing changed: the 10 s
  poll and the focus refresh send `since`, the entry read paints from the cache
  and schedules one revalidation after the first frame, and 刷新 / after a fetch
  / after a batch pass `wait=1` because those callers look at the result. A
  stale paint is labelled `最近更新 … · 更新中…` in the header.
- After a card action the client forgets its `generatedAt`, so the next poll
  cannot answer `unchanged` against a locally patched row.

## [0.22.0] - 2026-12-07

### Added

- **Periodic full sync now fetches the remote before it decides anything.** Every
  tick fetches all managed repositories (six at a time, 30 s timeout) and then
  syncs whatever has local work, local-only commits or commits to pull. A clean
  repository used to be invisible to the tick — `refsWithWork` only read the
  last known `ahead/behind`, so an upstream commit could never be noticed and
  the tick reported `skipped-idle` forever. That is what "periodic sync does not
  run in the background" looked like. The tick passes `skipFetch: true` to the
  pipeline, so the network is paid for once per run.
- `lib/autosync-state.mjs`: `lastRun`, `nextRunAt` and the failure count persist
  in `$DSH_HOME/workaround-git/autosync-state.json` (atomic write, deliberately
  separate from `managed.json`). The popover reports the real last automatic run
  after a host restart instead of 「还没有跑过自动同步」.
- **Catch-up and heartbeat.** `start()` keeps a persisted deadline that is still
  in the future and runs almost at once (≈2 s) when it already passed; a
  one-minute wall-clock heartbeat replaces an overdue timer that background
  throttling or sleep never fired. The next run is still armed only after the
  previous one finished, and a manual `tick()` while one is in flight is refused.
- `test/autosync-schedule.test.mjs`: 18 cases covering remote-first ticks,
  catch-up, the heartbeat, persisted state and the new failure policy.

### Changed

- **Repeated failures back off instead of switching the schedule off.** A failed
  fetch is transient and never counted (the next tick simply tries again, and a
  partial fetch lets the pipeline fetch for itself); consecutive *pipeline*
  failures stretch the interval ×4, capped at four hours, and show the reason in
  the popover. One success returns to the configured interval. Previously three
  failing ticks wrote `enabled: false`, so an offline period or a model outage
  silently killed a feature the user had turned on.
- The scheduler dedupes managed references by repository before fetching and
  running, so a workspace that also contains another managed repository cannot
  sync the same repository twice.
- `createSchedule` no longer writes settings (the `saveSettings` dependency is
  gone): it owns only its own bookkeeping file, and the panel stays the only
  writer of `managed.json`.
- `startAutosync` accepts `skipFetch` for a caller that already fetched this run
  (`runAutosync` passes options through), and `dedupeRefs` is exported from
  `lib/api.mjs` for the scheduler.

## [0.21.1] - 2026-12-02

### Changed

- AI commit-message drafts now start at the model's no-thinking reasoning effort (`off`) instead of `low`: a commit subject is short and format-constrained, so the cheapest advertised effort is the right default. On the enrigin `deepseek-flash` route `off` maps to the API value `none`, which its OpenAI-completions endpoint accepts (the old `disabled` value is rejected with `422`); a route that advertises `off` but rejects its wire value still drafts through the existing one-shot retry at the inherited effort.

## [0.21.0] - 2026-11-27

### Added

- Detail pane under the card board, so the workbench no longer ends in dead
  space: with no selection it summarizes the workspace (repository count, what
  needs attention, last refresh) and lists the repositories with uncommitted
  work, unpulled commits or a merge in progress; clicking a row or a card header
  opens that repository's path, workspace, branch, remote, last commit,
  ahead/behind and grouped change list, with a `返回汇总` control to close it.
  The pane is read-only on purpose: every write stays on the card, so it cannot
  start an action the user did not see.

### Changed

- Cards stretch to the taller board (about 55% of the workbench) with the change
  list scrolling inside and the clean state centered, instead of sitting at
  their content height and leaving the lower half of the panel empty.

## [0.20.5] - 2026-11-27

### Fixed

- Toggling the sidebar made the whole workbench jump: at the window edge the
  header reserved a 46 px band for the macOS window controls, so the expanded and
  collapsed states had different header heights and everything below moved by one
  row. The band is gone. The toolbar is one fixed row now: controls that no longer
  fit fold into a `⋯` menu (最近更新 / 性能 / 管理工作区 first, then the two counter
  chips), and a bar that would still wrap steps one density level down by itself.
  Density is seeded from the **window** width, never the pane width, so both
  sidebar states render the same toolbar and the workbench below never moves.
- The wrapped action row that used to land under the window controls when the
  page started at the window origin is gone with the wrapping: the single-row
  toolbar keeps its first control clear of the traffic lights, so the old 46 px
  inset workaround is no longer needed.

## [0.20.4] - 2026-11-27

### Fixed

- The strip's wheel handler turned every mostly-vertical wheel gesture into
  horizontal strip scroll, so the now-scrollable change list and the commit
  message box could not be wheel-scrolled with a trackpad or mouse wheel; the
  handler now yields to a nested scroll area (`.wg-files`, `.wg-msg`) and to the
  strip's own vertical overflow.
- The picker phase's empty header collapsed to 24 px, which put its bottom border
  inside the macOS traffic-light band when the page starts at the window origin;
  the header now keeps a 53 px minimum in every phase.
- The loading skeleton still drew full-pane cards before the real cards (now
  content-height) arrived, which made the first paint jump; the skeleton follows
  the compact card height.
- The disabled commit reason was mouse-only: both halves are `disabled`, so Tab
  skips them and the tooltip never reaches keyboard/AT users. While a draft is
  running or another action is busy, the message box's accessible name now
  carries the same reason.

## [0.20.3] - 2026-11-27

### Fixed

- At narrow widths the wrapped action row still landed under the desktop window
  controls: with the sidebar collapsed and a 720 px page, the status chips started
  at the header's `padding: 12px 20px` origin, where the macOS traffic lights
  (x 16–68, y 20–32) and the shell's ▯ / ⊕ buttons float. The page now marks the
  window-edge state (`data-window-edge="1"`, measured from the root's left offset
  on darwin) and the header reserves a 46 px top band, so the action bar stays
  clear of the controls at 720 px as well as 1280 px.
- 管理工作区 lost its screen name when the page title left the header; the picker
  now renders its own `管理工作区` heading above the display-settings card.

## [0.20.2] - 2026-11-27

### Fixed

- The panel header no longer draws a page title in the window's top-left corner,
  where the desktop shell draws the macOS traffic lights and its own window
  buttons: with the sidebar collapsed the page starts at the window origin, so
  the first two characters of 「工作区 Git」 sat underneath the traffic lights.
  The header is now an action bar that keeps to the right, and the heading stays
  in the accessibility tree as `h1.wg-sr-only`.
- Cards size to their content instead of stretching to the pane height. A clean
  repository used to render roughly 80% blank below its commit row; it now
  collapses to the commit box plus a compact 「没有未提交的更改」 block, and a
  long change list scrolls inside the card (capped at `min(46vh, 420px)`) so the
  strip no longer clips a card taller than the pane.
- A disabled commit split button looked like a washed-out enabled one: the
  `opacity: .45` primary left white text on a light periwinkle fill (about
  1.9:1), while the caret next to it stayed saturated. Disabled now renders as a
  ghost primary with a muted caret, and the tooltip / `aria-label` name what
  unlocks it (type a message, wait for the running action, or wait for the
  draft).
- The ✦ draft button was 22×22 px, below the 24×24 target; it is now 28×28 and
  the message box reserves room for it.

## [0.20.1] - 2026-11-26

### Changed

- README documents periodic full sync: where the setting lives, that the timer
  runs on the host and stops with DSH, that an idle workspace costs nothing,
  that a tick drafts and pushes unattended when there is work, and that three
  failing ticks switch it off. The API table lists `/api/autosync-config`, and
  `/api/state` is documented as carrying the `autoSync` block.

## [0.20.0] - 2026-11-26

### Added

- **Periodic full sync (panel half).** A clock button right of 完全同步 opens a
  popover with one switch and a 5 / 15 / 30 / 60 minute interval. It renders the
  host's `autoSync` block, so a schedule the host paused after repeated failures
  shows up switched off with the reason; a change saves and applies immediately
  instead of waiting for the 10 s poll. The button is tinted while the timer is
  armed, and the popover reports the last automatic run
  (`n 同步 / n 跳过 / n 失败`) plus the next deadline.
- The popover states what unattended mode does: it drafts and pushes without a
  human reading the message, does nothing on an idle workspace, and stops when
  DSH closes.

## [0.19.0] - 2026-11-26

### Added

- **Periodic full sync (host half).** `lib/autosync-schedule.mjs` repeats the
  完全同步 job on a timer that lives on the host, so it keeps running while the
  panel is closed. Off by default; intervals 5 / 15 / 30 / 60 minutes; the
  setting lives in `managed.json` (schema v3) next to the workspace list.
  - An idle workspace costs nothing: every tick probes the repositories first
    and records `skipped-idle` without fetching, drafting or committing when
    they are all clean and level with their upstream.
  - Three consecutive failing ticks (a failed row, `no-message`, or a thrown
    error) switch the schedule off and persist `enabled: false` with the reason,
    instead of repainting the same error every few minutes.
  - The next timer is armed only after a run finishes, so a slow workspace
    cannot queue a second run; a tick that is already in flight is refused.
- `POST /api/autosync-config` (`{ enabled, minutes }`) writes the setting and
  re-arms the live timer without a restart; `GET /api/autosync-config` and the
  `/api/state` payload now carry `autoSync` (`enabled`, `minutes`, `lastRun`,
  `nextRunAt`, `pausedReason`, `running`).
- `/api/autosync` jobs record `source: 'manual' | 'auto'`; a click that lands on
  a running automatic job takes it over, so the two entry points never compete
  for the same repositories.
- `test/autosync-schedule.test.mjs` (11 cases with an injected clock, timer and
  pipeline), `autoSync` coverage in `test/managed.test.mjs`, and a takeover case
  in `test/autosync.test.mjs`; `scripts/smoke-panel.mjs` walks the new route.

### Changed

- `readManaged()` returns `autoSync`; `writeManaged()` keeps the stored setting
  when the caller does not pass one, so saving the workspace list cannot switch
  periodic sync off. Store schema v2 → v3; an older build reading v3 ignores the
  field, so a downgrade is harmless.

## [0.18.8] - 2026-11-25

### Changed

- `test/access.test.mjs`: renamed the case that covers the bare `/api/health`
  path — it asserted the strip fallback but the title claimed something else.

## [0.18.7] - 2026-11-25

### Fixed

- The panel API had no DSH access check: `/workaround-git/api/*` answered any
  caller, so a web page open in the user's browser could read workspace paths
  and drive git (`stage`, `commit`, `push`, `restore`) against the user's
  repositories. Every request now passes `ctx.connection.requestRejection` —
  the host's Host/Origin fence (DNS rebinding, cross-site calls) plus its
  browser-auth cookie — before the path is even parsed. Refusals are `401`
  (no browser session) or `403` (another origin), in the panel's own JSON error
  shape. The gate fails closed: a host that exposes no `connection` service
  answers `503` instead of serving git to an anonymous caller.
- The prefix route now mounts only when both `webServer` and `connection`
  exist (`ctx.inject(['webServer', 'connection'], …)`). A web server without a
  fence means no panel, not an open one.

Reported by **fksylsy** on [awesome-dsh-plugin#17040](https://github.com/fksylsy/awesome-dsh-plugin/pull/17040).

## [0.18.6] - 2026-11-25

### Changed

- The one-click sync button names its scope: 「同步并提交 N 个」 when repositories have pending changes, 「完全同步」 otherwise. Label-only by decision: no per-action confirmation and no preflight; the hover title still lists the full fetch → draft → commit → rebase → push pipeline.

### Fixed

- Primary buttons used `--wg-accent` with white text (3.68:1 light, 2.75:1 dark). A new `--wg-primary: #2563eb` gives 5.17:1; disabled buttons keep their opacity. Verified in the harness at 1440/390/320 and dark: the computed background is `rgb(37, 99, 235)` and the sync/submit text no longer appears in the low-contrast list.

## [0.18.5] - 2026-11-25

### Fixed

- The card strip measured its column count before the strip mounted, so a 390/320px pane kept the preferred four columns and squeezed cards to 78/61px with 22 clipped nodes. The hook now re-runs when repository data arrives and uses one column at ≤720px; wider panes keep the preferred count. Verified in the harness: 390 → 1 column / 350px card, 320 → 1 / 280, 1440 → 4 / 341; the strip scroll arrow is back on narrow panes.

## [0.18.4] - 2026-11-24

### Fixed

- Confirm dialog and diff/history drawer now move focus into the surface when it opens, keep Tab inside, close on Escape, and restore focus to the triggering file row; a shared `useFocusTrap` hook covers both. Verified in the offline harness at 1440×900: active element is the cancel button, Tab cycles cancel → delete → cancel, Escape closes and returns to the file row.

## [0.18.3] - 2026-11-20

### Changed

- `docs/screenshots/panel.png` re-shot from the current panel (four cards, batch draft and one-click sync toolbar); the stale `status-table.png` is removed and its README block dropped rather than shipping a picture of a UI the plugin no longer draws.

### Added

- `screenshots.json` at the repo root declares the storefront screenshots, so plugin markets show this panel image in a fixed order instead of extracting images from the README.

## [0.18.2] - 2026-11-19

### Fixed

- Drafts failed with `model produced no message (finish: [object Object])` on the configured enrigin route: the model advertises `off`, but the endpoint rejects the wire value it maps to, so the call ended with an empty error finish and the error text lost the failure detail. Drafts now run at `low` (advertised and accepted), retry once at the inherited effort when the cheap effort ends empty before any text, remember the winning effort per route, and name the provider's failure code/message when every attempt stays empty.

## [0.18.1] - 2026-11-19

### Changed

- AI commit-message drafts now run at the cheapest reasoning effort the model advertises (`off`) instead of inheriting the session's effort (typically `max`): a commit subject is a short, format-constrained output, so the thinking tokens only added latency. A model that does not advertise `off` keeps the inherited effort, because dsh rejects an explicit unsupported effort instead of clamping it.

## [0.18.0] - 2026-11-18

### Changed

- ⚡ 一键同步 is now 完全同步, with an inline two-arrow cycle icon instead of the emoji. The glyph inherits the button colour and the panel's line-icon weight, and the label no longer mixes an OS emoji font into a 12 px label. The sync notice, the progress tooltip and the version-mismatch error say 完全同步 too.

## [0.17.0] - 2026-11-17

### Changed

- 批量添加并提交 is gone from the header. Batch drafting (批量生成提交信息) still fills every card's message box; committing stays per card (提交 / 提交并推送) or across the whole workspace through ⚡ 一键同步. The host `/api/batch` still accepts `action: "commit"` for API callers.

## [0.16.0] - 2026-11-17

### Changed

- The panel keeps one view: the horizontal card strip. The 网格 / 列表 toggle, its `wg-view` preference and the single-column list CSS are gone.
- 批量拉取 / 批量推送 are gone from the header. Pull and push stay per card (`↓` / `↑`) and across the whole workspace via ⚡ 一键同步; the `/api/batch` pull/push actions remain available to API callers.

## [0.15.0] - 2026-11-17

### Added

- Optimistic stage / unstage: the file row moves on the click frame, the card reconciles with `POST /api/repo-state` right after, and a refused request restores the previous row and reads the truth before reporting the error.
- Skeleton cards and a module-scope snapshot: re-entering the panel paints the previous cards immediately instead of blanking the body, and the first-ever open shows four card silhouettes under a live toolbar.

### Changed

- `refreshState` drops a `/state` response when a local row write happened while it was in flight (recorded as `state:dropped`), so a poll can no longer flash a pre-click row back.

## [0.14.0] - 2026-11-17

### Added

- `POST /api/repo-state`: one repository's card payload, in the same shape `/api/state` returns, so the panel can refresh a single card after an action.
- `repoRowFromSnapshot()` in `lib/state.mjs`: the one builder for a card row, shared by the entry read and the new route, so the two shapes cannot drift.

### Changed

- A card action refreshes only its own card. On the measured workspace a stage click was 47 ms of git plus 136 ms of full-state reload (183 ms total); the reload is now one repository. `open`, `terminal`, `copy` and the card's own 刷新 cannot change git state and skip the re-read entirely.
- If the single-card read fails, the card falls back to a full `/state` refresh instead of keeping a stale row on screen.

## [0.13.1] - 2026-11-17

### Changed

- `docs/perf-baseline.md` carries the client-side capture from the panel's own 性能 button (0.13.0, 7 cards, idle machine): first card 165 ms with 155 ms spent in `/api/state`, a stage action 183 ms with 136 ms of it a full-state reload, 3 ms to paint the strip, zero long tasks. T2 and T3 are triggered; T4/T5 are parked because the render is not the cost.

## [0.13.0] - 2026-11-17

### Added

- The panel measures itself: a **性能** button in the header starts a recording run, a banner lists the four interactions to perform, and **结束测量** stops it, shows a p50/p95 table per span plus long tasks, and saves it. No console, no `localStorage`, no reload.
- `POST /api/perf` writes one report to `$DSH_HOME/workaround-git/perf-report.json` (atomic write, bounded by the existing 1 MiB body limit, stamped with `pluginVersion` and `savedAt`). Diagnostics only: never inside a repository, never read at runtime.

### Changed

- `wg-perf` is a runtime switch now. The entry spans (`entry:managed`, `entry:state`, `mount:firstCard`, `state:firstCard`) are always recorded — four timestamps per mount — so a run started minutes after the panel opened still reports the first paint; everything else records only between start and stop. `localStorage['wg-perf']='1'` remains as a console escape hatch.
- `docs/perf-baseline.md` §5 describes the two-click flow instead of a console procedure; README lists the new route and the button.

## [0.12.4] - 2026-11-17

### Changed

- `docs/perf-baseline.md` notes that the entry payload tracks how many files are dirty (6.6 kB with two dirty repositories, 6.1 kB right after committing), so payload sizes are only comparable between captures with the same working tree.

## [0.12.3] - 2026-11-17

### Added

- `docs/perf-baseline.md`: the measured entry path on a real set of managed workspaces (8 workspaces, 7 cards), where its 45 `git` spawns go, what the panel does not measure yet, and the thresholds that decide the next optimization round (per-workspace reads, single-repository reads, optimistic updates, memo/structural sharing, diff virtualization, fetch coalescing).

### Changed

- README's development sanity checks include `bench-panel --breakdown` and point at the baseline.
- AGENTS.md test count corrected to 79 tests, about 12 seconds (was 58 tests, about 35 seconds).

## [0.12.2] - 2026-11-17

### Added

- `wg-perf` instrumentation in the panel, off unless `localStorage['wg-perf'] === '1'`: spans for the entry path (`entry:managed`, `entry:state`, `mount:firstCard`, `state:firstCard`), every card action (`action:<name>:response` / `:refresh` / `:idle`), background polls and focus refreshes (`state:reload` with `reason`), the diff drawer (`diff:fetch`, `diff:render`), plus long tasks over 50 ms. `window.__wgPerfReport()` / `__wgPerfClear()` are bound from `apply()`; with the flag off nothing is recorded and the report answers `{ enabled: false, hint }`. No render path changes.

## [0.12.1] - 2026-11-17

### Added

- `scripts/bench-panel.mjs --breakdown` splits the panel's entry cost into per-workspace discovery, one snapshot per repository and one per-command breakdown per repository, and reports how many `git` processes one `/api/state` read spawns.
- `scripts/bench-panel.mjs --json` for before/after captures, `--http` for p50/p95 of the live panel API (`--base=` or `$DSH_WEB_URL`), and `--workspace=<id|path>` to narrow a run.
- `gitSpawnStats()` / `resetGitSpawnStats()` in `lib/git.mjs`: measurement-only counters, so the bench can attribute an entry read to processes instead of guessing. No plugin behaviour reads them.

### Changed

- The default `bench-panel` output keeps its existing lines and now also reports spawn count and payload size per run.

## [0.12.0] - 2026-11-17

### Added

- Card-level removal: the card menu (right-click, or the new `⋯` button in the header) now has 「从面板移除…」. After a confirmation that spells out nothing is deleted, it records the repository scope in `hiddenRepos`; 「已隐藏的仓库」 in 管理工作区 lists it and 恢复 brings the card back.
- `POST /api/hidden-repos` hides one card (`{workspaceId, repo, hidden: true}`) or restores one (`{path, hidden: false}`), reusing the managed-workspace and repository-containment guards.

### Changed

- `$DSH_HOME/workaround-git/managed.json` is schema v2: `hiddenRepos` lists hidden card scopes. A v1 file reads as an empty list; an older build ignores the field and only brings the hidden cards back.
- `POST /api/managed` merges instead of replacing. Entries already managed keep their id and `addedAt`, so a workspace dsh no longer lists can only be removed deliberately and is never dropped by a re-validation; new entries are still checked for existence and git content; an empty selection is accepted.
- 管理工作区 lists managed workspaces dsh no longer knows with a 「不在 dsh 工作区中」 badge, lets any managed row be unchecked even when its folder is gone or its repository was removed, shows rejected entries and request errors, and adds 返回面板.
- `/api/state`, `/api/fetch`, `/api/batch` and `/api/autosync` skip hidden cards, so the batch bar acts on exactly what the panel shows.

### Fixed

- A card with no matching dsh workspace — a repository under a `contains` workspace, e.g. `official-api.bak` under `support` — could not be removed at all: the picker only listed workspaces, and the card menu had no remove action. The only path was to unmanage the whole parent workspace.

## [0.11.1] - 2026-11-17

### Fixed

- `test/autosync.test.mjs` asserted the parallel-draft case against wall-clock time (< 800 ms), which is unreachable on Windows where the five git stages dominate; it now asserts that the three draft calls overlap (`maxInFlight >= 2`), the actual behaviour under test.

## [0.11.0] - 2026-11-13

### Added

- **Per-stage progress for 一键同步.** `POST /api/autosync` now starts a job and
  returns `{ jobId, total, reusedFetch }` immediately; the panel polls
  `GET /api/autosync/<id>` every 250 ms and paints:
  - a header bar with `已完成/总数 · 当前阶段 · 已用秒数`, naming every stage that is
    running at that moment (e.g. `抓取/生成中`);
  - a five-dot strip per card (抓取 / 生成 / 提交 / 合并 / 推送) with pending,
    running, done, skipped and failed states, plus the per-repo elapsed time
    once it settles and per-stage milliseconds in the hover title.
  Finished jobs stay readable for ten minutes and the last snapshot stays on
  screen as a record; card actions are dimmed for a repo while it is in flight.
- `syncRepo(..., { fetchFirst: false })` so the pipeline integrates the remote
  without re-fetching refs it already fetched seconds earlier.

### Changed

- **一键同步 runs in parallel waves.** It used to be one repo at a time, two at a
  time: every dirty repository paid its own model call in a queue, so a
  twelve-repo workspace cost the *sum* of the drafts. Now every repository
  fetches at once and, because the network round trip and the model call are
  independent, drafts and commits while the fetch is still in flight; rebase and
  push are one wave each. Measured against twelve local repositories with a 2.8 s
  model call, the whole job took 3.3 s — about 0.4 s of pipeline overhead on top
  of the slowest single model call.
- A remote check that finished within the last 15 seconds (the panel's own
  background fetch) is reused, so clicking 一键同步 right after opening or
  refreshing the panel skips the fetch wave entirely. `POST /api/fetch` records
  the timestamp only when every repository succeeded.
- Per-repo `steps` are now `fetch` / `draft` / `commit` / `merge` / `push` with
  `pending | active | done | skipped | failed` instead of the old free-form
  action strings, and the job snapshot carries `rows` (per repo) rather than the
  old single-shot `results`.

## [0.10.0] - 2026-11-12

### Added

- **一键同步 (`⚡ 一键同步`)** — the whole batch flow behind one click, for every
  managed repository, in order: `git fetch` → model-drafted commit message plus a
  commit for the pending changes → `git pull --rebase` → `git push`.
  - New `POST /api/autosync` and `lib/autosync.mjs` (`autosyncRepo` / `autosyncRefs`),
    built from the existing `git.mjs` primitives; each repo is one result row with
    a `steps` breakdown (`fetch` / `commit` / `merge` / `push`).
  - Skips instead of forcing: no remote, no upstream, an unfinished
    merge/rebase/cherry-pick, unresolved conflicts, or a commit message the model
    could not produce. A conflicting rebase stops that repo, leaves it mid-rebase
    for the conflict lane, and never pushes.
  - `push` runs with `setUpstream: false` and no `--force`, so a rejected
    non-fast-forward push is reported, not forced.
- The button is the toolbar's only primary (filled) button and sits right of
  `✓ 批量添加并提交`; a `正在一键同步…` header chip and one `一键同步：N 同步 / M 跳过 / K 失败`
  result line report progress.
- `test/autosync.test.mjs` (9 cases against real git) and a one-click section in
  `scripts/smoke-panel.mjs`.

### Changed

- `✓ 批量添加并提交` lost its primary fill so the bar has exactly one filled
  button; behaviour is unchanged.

## [0.9.0] - 2026-11-08

### Added

- Batch commit-message generation no longer looks frozen: the header shows a spinner chip (`正在生成提交信息（N 个仓库）…`, `role="status"`), every target card whose message box is still empty swaps it for a shimmering skeleton, cards that already hold text get a violet outline, the batch button carries a spinner while it is disabled, and the per-card ✦ button spins during a single-repo draft. Commit controls on a generating card are disabled so a click cannot race the incoming draft. `prefers-reduced-motion: reduce` replaces the shimmer with a static tint.

## [0.8.0] - 2026-11-03

### Changed

- Cards that carry a next action now sort to the front of the strip: conflicts, an in-progress merge / rebase / cherry-pick / revert, uncommitted files, unpushed commits, commits waiting to be pulled, and a card that failed to read all rank ahead of the idle ones. The sort is stable, so the workspace order the user picked is preserved inside each group, and a clean card stops costing attention until the strip is scrolled to it.
- Reordering is animated: a card that changes slot is inverted by its layout delta (`offsetLeft` / `offsetTop`, so scrolling never counts as a move), then released over 200 ms with `cubic-bezier(.23, 1, .32, 1)`. `prefers-reduced-motion: reduce` reorders instantly.

## [0.7.0] - 2026-11-03

### Added

- A loading chip for the background remote check: a 700 ms spinner next to 检查远端更新…, announced through `role="status"` / `aria-live="polite"` and frozen under `prefers-reduced-motion`. Toolbar buttons also scale to 0.97 on press so a click is visibly heard.

### Changed

- Entering the panel no longer waits for the remote check. It reads the managed store (`GET /api/managed`), renders the toolbar in the first frame, and starts the `git fetch` round 150 ms later; the four batch buttons stay clickable while that check runs. The fetch measured 3.6–5.2 s per GitHub repo here, all of which used to be spent with the buttons greyed out.
- The header is not gated on the workspace probe any more: `GET /api/workspaces` — which classifies every dsh workspace with git — is requested only when the picker opens. The entry path is one cheap read followed by `/api/state`, so the panel no longer scans workspaces it does not display.
- A batch 拉取 / 推送 clicked while the background check is running waits for that check instead of starting a second fetch against the same repositories.

## [0.6.1] - 2026-11-03

### Added

- `repoSnapshot` and `parsePorcelainV2Z` in `lib/git.mjs`: one snapshot per card now answers what `repoStatus` + `repoChangeList` + `repoRemote` + `repoRootAt` answered in three sequential waves. A parity test pins it against the old primitives, including a stopped merge and its conflicted files.
- `scripts/bench-panel.mjs` — measures the panel entry path on this machine's managed workspaces (`GET /api/managed` read, `/api/state` runs, and `--fetch` for a network probe); read-only.

### Changed

- `GET /api/state` is cheaper: one `rev-parse` (work-tree root, scope prefix, git dir), one `status --porcelain=v2 --branch -z` that supplies both the counts and the grouped file list, `log -1` and `remote get-url` all run concurrently, and the per-file numstat is skipped for a clean repository. Measured here with seven managed workspaces: 937 ms → 560–700 ms for the same six repositories. The response shape is unchanged.
- The remote URL is cached for 60 s (`repoRemote(…, { fresh: true })` bypasses the cache), so the panel's 10 s poll no longer respawns git for every card.
- `GET /api/state` reads workspace ids and titles from dsh's registry (`rawWorkspaces`) instead of probing every workspace with git; the git-probing classification stays in `/api/workspaces`, which only the picker asks for.
- `/api/fetch` runs six repositories at a time instead of four, shortening the background remote check.

## [0.6.0] - 2026-11-03

### Added

- Conflict lane, host and panel: `repoStatus` reports the in-progress operation (`sequencer`: merge / rebase / cherry-pick / revert) and the unmerged file names, not just a count.
- `git_workspace_conflicts` (new tool): `list` the operation and its files, resolve with `ours` / `theirs` / `stage`, then `continue` or `abort` (`abort` requires `confirm: true`; `dryRun` lists what would be lost).
- `git_workspace_stage` and `git_workspace_restore` (new tools): file-level stage/unstage, and discard/stash with an explicit `confirm: true` for the irreversible one.
- `git_workspace_commit` gains `stagedOnly` and a per-repo `paths` map: commit the index as it is, or stage and commit only the listed files (`git commit --only`), leaving other staged work in place.
- Panel conflict actions: conflict rows lead with 用 Ours 解决 / 用 Theirs 解决 / 标记为已解决; an operation in progress shows a badge with 中止… and 继续; a fully resolved merge's commit button becomes `✓ 完成合并并提交` and sends `allowSequencer: true`.
- Panel live refresh: 10 s poll while the page is visible and the batch bar idle, immediate refresh on window focus / tab-again (2 s throttle), quiet poll failures, a `最近更新 HH:MM:SS` stamp, and a reentrancy guard on card actions.
- `POST /api/resolve` and `POST /api/sequencer`; `/api/commit` accepts `allowSequencer`.

### Changed

- `commitRepo` refuses to commit while a merge / rebase / cherry-pick / revert is in progress unless `allowSequencer` is set, so a batch commit can no longer conclude a merge by accident. A merge resolved to exactly the target side leaves a clean tree; that case used to report `nothing-to-commit` and made the merge commit impossible.
- `git_workspace_status` names the conflicted files and marks the current operation; `/api/commit` answers 409 for `conflict` and `sequencer-active` instead of a generic 500.
- Panel and API containment checks resolve symlinks/junctions: a junction inside a managed workspace that points elsewhere is refused instead of running git outside the workspace.

### Fixed

- Panel conflict rows always showed 文件历史 because the guard compared against `'conflict'` while the section key is `'conflicts'`.

## [0.5.2] - 2026-10-31

### Changed

- 面板单卡「✓ 提交」改为先 `git add --all` 再提交：提交框里有 message 时，未暂存的修改与未追踪文件一并进入暂存区，与批量「✓ 批量添加并提交」一致；按钮 `title` 说明这一行为。`/api/commit` 的 `commitRepo` 调用从 `addAll: false` 改为 `true`。

### Fixed

- `commitRepo(..., { addAll: true })` 在存在合并冲突时直接返回 `action: 'conflict'`，避免 `git add --all` 把冲突标记静默标成已解决、再提交出去。

## [0.5.1] - 2026-10-31

### Added

- `README.md` gains a **Screenshots** section: the sidebar panel (one card per repository) and the `git_workspace_status` table, captured from the running app and stored under `docs/screenshots/`. dsh's plugin market derives its catalog preview from README images, so the same two files serve there.

## [0.5.0] - 2026-10-30

### Added

- ✓ 批量添加并提交 in the batch bar: stages every pending change in each managed scope and commits it with the card's current message, so a batch suggest → batch commit flow is one click after the drafts exist.
- `POST /api/batch` action `commit`: takes a `messages` map keyed by absolute repo path, stages what is pending, and commits per repo. Repos without a message, with merge conflicts, or with nothing pending are reported separately instead of being committed with an empty or borrowed message.

### Changed

- Card commit messages now live in the page state instead of each card, so the batch commit sends exactly what the inputs show (manual edits included) and clears the message only for repos it actually committed.
- The batch button stays grey until every repo with pending changes has a non-empty message; its tooltip names the reason.

## [0.4.0] - 2026-10-30

### Added

- A workspace that is a subdirectory of a git repository is now a valid scoped workspace: classification asks git for the work-tree root (`rev-parse --show-toplevel`) instead of looking for `.git`, so a module directory of a large repository can be managed on its own. Its card reports only that directory's branch state, changes and line counts, and the same rule applies to `git_workspace_*` when the session workspace is such a subdirectory.
- Managing a repository root and a module inside it side by side is allowed: card identity is (repository root, scope), so the two scopes coexist while the same pair discovered twice — a nested repository also managed on its own — still collapses to one card.

### Changed

- `discoverRepos` includes the start directory when it sits inside a work tree, and the scoped primitives (`status`, change list, numstat, draft digests, diff) run with a `.` pathspec so they never report files outside the scope.

### Fixed

- Committing from a scoped workspace refuses with `scope-conflict` when the shared index holds changes staged outside the module, instead of sweeping another module's work into the commit; stage-all and stash-all stay inside the scope too.

## [0.3.2] - 2026-10-30

### Fixed

- One physical repository rendered twice in the panel: a managed workspace can itself be a git repository and contain other managed repositories (`~/.dsh` holds `dsh-looptree-dashboard`, `dsh-remote-ctx` and `dsh-workaround-git`). `/api/state` reported the nested repos once per workspace, so seven cards stood for four repositories and the header counters doubled. A repo that is its own managed root now owns itself and is otherwise owned by the closest ancestor workspace; `managedWorkspacesState` and `managedRepoRefs` (batch pull / push / AI drafts) share that rule, so batch actions no longer run twice on one repo.

## [0.3.1] - 2026-10-30

### Fixed

- Test fixtures now pin `pull.rebase=false` through `GIT_CONFIG_*`: with a global `pull.rebase=true`, the `git pull --ff-only` calls tried to rebase and the dirty fixture repo made them fail, so `core.test.mjs` and `plugin.test.mjs` aborted with `cannot pull with rebase`.

## [0.3.0] - 2026-10-30

### Added

- 管理工作区 gained a 显示设置 row with a `默认每屏显示项目数` selector (1–8, default 4); the choice is stored in `localStorage` under `wg-columns` and applied immediately. The strip still shrinks the count when the pane is too narrow for a 260 px card.

## [0.2.0] - 2026-10-30

### Added

- Card state colours: a state dot in the card header and a tinted card (amber = local changes, blue = commits to pull, green = commits to push, red = conflicts) so repositories that need action stand out in the strip.
- Coloured count chips for `↑ahead` / `↓behind` / files, section count pills (staged = green, changes = amber), VS Code-style file status colours (M amber, A/U green, D red, R violet) and `+` / `−` line counts.
- Header counters: `N 个仓库可更新` and `N 个仓库待提交`; batch buttons are colour-coded (pull blue, push green, AI drafts violet).

### Changed

- The AI draft button uses the violet accent and the primary commit button darkens on hover.

## [0.1.1] - 2026-10-30

### Added

- `AGENTS.md` version policy: every commit advances the version — `feat` bumps minor, `fix` / docs / test / chore bump patch, a breaking change bumps minor while 0.x — with `package.json` and a dated `CHANGELOG.md` section landed in the same commit; tags and `npm publish` stay with the user.

## [0.1.0] - 2026-10-30

### Added

- `git_workspace_status` — one table for every repo: branch, working-tree state, ahead/behind, last commit.
- `git_workspace_sync` — per-repo `fetch` + integration (`ff-only` by default, `rebase` or `merge` optional); dirty working trees are skipped with the reason.
- `git_workspace_changes` — per-repo diff digest (files, line counts, recent commit subjects) for writing commit messages.
- `git_workspace_commit` — batch commit where every repo carries its own message from a `messages` map; repos without an entry are skipped.
- `git_workspace_push` — batch push, setting upstream on first push.
- Automatic repo discovery under the session workspace, bounded by `maxDepth` and a 200-repo cap, skipping `node_modules`, build output, and dot-directories.
- `dryRun` on `sync`, `commit`, and `push`; the sync preview still fetches so it cannot report a stale divergence.
- `root` confined to the calling session's workspace, with `allowOutsideRoot` as the explicit opt-out.
- Zero runtime dependencies, zero build step.
- `scripts/validate-schema.mjs` — optional check that every definition compiles under the real `@deepseek-ai/dsh-tools`.

[Unreleased]: https://github.com/Roshenn/dsh-workaround-git/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Roshenn/dsh-workaround-git/releases/tag/v0.1.0
