/**
 * dsh-workaround-git — browser half.
 *
 * Registers one left-sidebar entry plus its main-area page, following the same
 * ModuleLoader contract as the other client plugins in this profile:
 * `window.__ModuleLoader__.load({ id, factory })`, exports `{ name, inject, apply }`.
 *
 * Layout: one vertical card per repository in a single horizontal strip (4
 * visible by default, extra cards scroll sideways). The card follows VS Code's
 * source-control layout: commit box on top, then the staged / changes sections,
 * with hover actions and a context menu per file.
 */
window.__ModuleLoader__.load({
  id: 'dsh-workaround-git',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;

    const React = require('react');
    const h = React.createElement;

    const API = '/workaround-git/api';
    const PANEL_ID = 'workaround-git';
    const PANEL_LABEL = '工作区 Git';
    const COLUMNS_KEY = 'wg-columns';
    const MIN_COLUMN = 260;
    const NARROW_BREAKPOINT = 720;
    const GAP = 12;
    const DEFAULT_COLUMNS = 4;
    const MAX_COLUMNS = 8;
    /**
     * The five stages of one-click sync, in pipeline order. Kept in step with
     * STAGES in lib/autosync.mjs — the browser bundle cannot import it, and the
     * label belongs to the panel, not to the host.
     */
    const SYNC_STAGES = [
      ['fetch', '抓取'],
      ['draft', '生成'],
      ['commit', '提交'],
      ['merge', '合并'],
      ['push', '推送'],
    ];
    const SYNC_STAGE_LABELS = Object.fromEntries(SYNC_STAGES);

    /**
     * `wg-perf` instrumentation — driven by the panel's 性能 button.
     *
     * Clicking 性能 starts a run; every span then lands in a ring buffer, and
     * 结束测量 posts the summary to `POST /api/perf`, which writes
     * `perf-report.json` next to `managed.json`. The four entry spans are
     * recorded even while idle (a handful of timestamps per mount), so pressing
     * the button after the panel has been open for a while still has the first
     * paint to report.
     *
     * `localStorage['wg-perf']='1'` stays as a console escape hatch: it starts
     * the recorder at load and is never required by the button path.
     */
    const PERF_KEY = 'wg-perf';
    const PERF_FROM_STORAGE = (() => {
      try {
        return localStorage.getItem(PERF_KEY) === '1';
      } catch {
        return false;
      }
    })();
    /** Recorded even when the recorder is off; the entry path costs ~1 µs. */
    const PERF_ALWAYS = new Set(['entry:managed', 'entry:state', 'mount:firstCard', 'state:firstCard']);
    const PERF_MAX_SPANS = 400;
    const perfSpans = [];
    const perfPoints = new Map();
    let perfLongTasks = { count: 0, max: 0, last: [] };
    let perfObserver = null;
    let perfEnabled = PERF_FROM_STORAGE;

    function perfNow() {
      return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
    }

    /** Remember "this moment happened", so a later span can be measured from it. */
    function perfPoint(name) {
      perfPoints.set(name, perfNow());
    }

    function perfRecord(name, value, detail) {
      if (!perfEnabled && !PERF_ALWAYS.has(name)) return;
      perfSpans.push({ name, ms: value, at: Date.now(), detail: detail ?? null });
      if (perfSpans.length > PERF_MAX_SPANS) perfSpans.splice(0, perfSpans.length - PERF_MAX_SPANS);
    }

    /** DevTools timeline marker, so a profile lines up with these span names. */
    function perfMark(name) {
      if (!perfEnabled) return;
      try {
        performance.mark(`wg:${name}`);
      } catch { /* noop */ }
    }

    function perfPercentile(values, p) {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
      return sorted[index];
    }

    function perfSummarize(values) {
      return {
        count: values.length,
        p50: Math.round(perfPercentile(values, 0.5)),
        p95: Math.round(perfPercentile(values, 0.95)),
        max: Math.round(Math.max(...values)),
      };
    }

    function perfSummaries() {
      const grouped = new Map();
      for (const span of perfSpans) {
        if (!grouped.has(span.name)) grouped.set(span.name, []);
        grouped.get(span.name).push(span.ms);
      }
      const spans = {};
      for (const [name, values] of grouped) spans[name] = perfSummarize(values);
      return spans;
    }

    /** One run, ready to render, copy or post to `/api/perf`. */
    function perfReport(context) {
      return {
        enabled: perfEnabled,
        capturedAt: new Date().toISOString(),
        context: context ?? null,
        spans: perfSummaries(),
        points: Object.fromEntries(perfPoints),
        longTasks: perfLongTasks,
        recent: perfSpans.slice(-60),
      };
    }

    function perfClear() {
      perfSpans.length = 0;
      perfPoints.clear();
      perfLongTasks = { count: 0, max: 0, last: [] };
    }

    function perfWatchLongTasks() {
      if (perfObserver !== null || typeof PerformanceObserver !== 'function') return;
      try {
        perfObserver = new PerformanceObserver((list) => {
          if (!perfEnabled) return;
          for (const entry of list.getEntries()) {
            perfLongTasks.count += 1;
            perfLongTasks.max = Math.round(Math.max(perfLongTasks.max, entry.duration));
            perfLongTasks.last.push({ ms: Math.round(entry.duration), at: Math.round(entry.startTime) });
            if (perfLongTasks.last.length > 20) perfLongTasks.last.shift();
          }
        });
        perfObserver.observe({ entryTypes: ['longtask'] });
      } catch { perfObserver = null; /* longtask is Chromium-only */ }
    }

    /**
     * Start a run: keep the entry spans of the current mount (they cannot be
     * re-measured without a reload) and drop whatever a previous run left.
     */
    function perfStart() {
      const latest = new Map();
      for (const span of perfSpans) {
        if (PERF_ALWAYS.has(span.name)) latest.set(span.name, span);
      }
      perfSpans.length = 0;
      for (const span of latest.values()) perfSpans.push(span);
      perfLongTasks = { count: 0, max: 0, last: [] };
      perfPoints.delete('diff:requested');
      perfWatchLongTasks();
      perfEnabled = true;
    }

    function perfStop() {
      perfEnabled = false;
    }

    if (PERF_FROM_STORAGE) perfWatchLongTasks();

    /**
     * The last state the panel painted. Re-mounting (switching sidebar pages and
     * coming back) renders these cards immediately and refreshes behind them,
     * instead of blanking the body for another `/state` round trip.
     */
    let lastSnapshot = null;

    const CSS = `
      .wg-root { box-sizing: border-box; position: relative; height: 100%; min-height: 0; display: flex; flex-direction: column;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        color: var(--wg-fg); background: var(--wg-bg); }
      .wg-root *, .wg-root *::before, .wg-root *::after { box-sizing: border-box; }
      /* No visible page title: the host window already owns the top-left corner
         (macOS traffic lights and its own window buttons), so a title here would
         be drawn underneath them. The action bar keeps to the right, and the
         heading survives for screen readers as .wg-sr-only. */
      .wg-head { flex: 0 0 auto; display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 12px 20px;
        border-bottom: 1px solid var(--wg-line); min-height: 53px; }
      /* The header keeps one row at every pane width so the content below never
         shifts when the sidebar toggles: secondary controls fold into the ⋯ menu
         instead of wrapping. Levels are chosen from the window width, never from
         the pane width, so both sidebar states render the same toolbar. */
      .wg-more { display: none; }
      .wg-root[data-layout="compact"] .wg-more,
      .wg-root[data-layout="narrow"] .wg-more { display: inline-block; }
      .wg-root[data-layout="compact"] .wg-secondary,
      .wg-root[data-layout="narrow"] .wg-secondary,
      .wg-root[data-layout="narrow"] .wg-brand-name,
      .wg-root[data-layout="narrow"] .wg-sep { display: none; }
      .wg-muted { color: var(--wg-muted); }
      .wg-grow { flex: 1 1 auto; }
      /* Panel identity sits at the header's left edge: every action is
         right-aligned, so this corner is the only quiet space in the bar. The
         host window keeps its own title bar above this row, so the label is not
         drawn under the macOS traffic lights — only inside a pane. The summary
         dot owns the facts that used to sit in three separate chips next to the
         buttons, which kept the action cluster in one row at every width. */
      .wg-brand { display: inline-flex; align-items: center; gap: 7px; flex: 0 0 auto; }
      .wg-brand-tile { flex: 0 0 auto; width: 22px; height: 22px; border-radius: 6px;
        display: inline-flex; align-items: center; justify-content: center;
        background: color-mix(in srgb, var(--wg-accent) 12%, transparent); color: var(--wg-accent); }
      .wg-brand-name { font-size: 13px; font-weight: 600; letter-spacing: .01em; white-space: nowrap; }
      .wg-sep { flex: 0 0 auto; width: 1px; height: 14px; background: var(--wg-line); }
      .wg-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--wg-line); }
      .wg-dot-ok { background: var(--wg-ok); }
      .wg-dot-warn { background: var(--wg-warn); }
      .wg-dot-accent { background: var(--wg-accent); }
      .wg-dot-danger { background: var(--wg-danger); }
      .wg-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 16px 20px 40px;
        display: flex; flex-direction: column; }
      .wg-panel { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
      /* The workbench is a 2:1 split: the card board takes two thirds (cards
         stretch to it, the change list scrolls inside) and the pane underneath
         takes the last third, so the page is used all the way down instead of
         ending in dead space. */
      .wg-strip-wrap { position: relative; flex: 2 1 0; min-height: 240px; }
      .wg-strip { height: 100%; overflow-x: auto; overflow-y: hidden; padding-bottom: 10px; scrollbar-width: thin; }
      .wg-strip:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: 2px; }
      .wg-grid { display: grid; grid-auto-flow: column; align-items: stretch; gap: ${GAP}px; height: 100%;
        grid-auto-columns: calc((100% - (var(--wg-cols, 4) - 1) * ${GAP}px) / var(--wg-cols, 4)); }
      .wg-scroll { position: absolute; top: 50%; transform: translateY(-50%); z-index: 2; width: 26px; height: 54px;
        display: flex; align-items: center; justify-content: center; border-radius: 8px;
        border: 1px solid var(--wg-line); background: var(--wg-card); color: var(--wg-fg); font-size: 18px;
        line-height: 1; cursor: pointer; box-shadow: 0 2px 10px rgba(0, 0, 0, .14); }
      .wg-scroll:hover { border-color: var(--wg-accent); }
      .wg-scroll:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: 1px; }
      .wg-scroll-left { left: 6px; }
      .wg-scroll-right { right: 6px; }
      /* Detail pane under the board: workspace summary by default, the selected
         repository once a card header is clicked. One height for both modes:
         the pane is always the bottom third, so neither a repository with more
         changed files nor switching modes can resize it. */
      .wg-detail { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column;
        border-top: 1px solid var(--wg-line);
        /* One step off the card surface: the pane now always owns the bottom
           third, and on the light theme card and page are both #fff, so without
           the tint the reserved area would still read as empty page. */
        background: color-mix(in srgb, var(--wg-line) 30%, var(--wg-card)); }
      .wg-detail-head { flex: 0 0 auto; display: flex; align-items: center; gap: 10px; padding: 8px 12px;
        border-bottom: 1px solid var(--wg-line); min-width: 0; }
      .wg-detail-title { font-size: 12px; font-weight: 600; min-width: 0; overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap; }
      /* Summary counts ride the title row: a status line of their own cost a
         full text line for three chips. */
      .wg-detail-chips { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; }
      .wg-detail-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 8px 12px 12px;
        display: grid; grid-template-columns: minmax(220px, 320px) minmax(0, 1fr); gap: 10px 18px;
        align-content: start; }
      .wg-detail-body[data-single="1"] { grid-template-columns: minmax(0, 1fr); }
      .wg-detail-facts { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
      /* Label and value on one line: stacked captions turned the six facts into
         a 290px column, which a short detail pane can only show by scrolling. */
      .wg-fact { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
      .wg-fact > .wg-detail-label { flex: 0 0 46px; margin-bottom: 0; font-size: 11px; }
      .wg-fact > .wg-detail-value { flex: 1 1 auto; min-width: 0; }
      .wg-detail-label { font-size: 10.5px; color: var(--wg-muted); margin-bottom: 2px; }
      .wg-detail-value { font-size: 12px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-detail-value.wg-path { white-space: normal; word-break: break-all; }
      .wg-detail-row { display: flex; align-items: center; gap: 8px; height: 22px; padding: 0 4px;
        border-radius: 5px; cursor: pointer; font-size: 12px; min-width: 0; }
      .wg-detail-row:hover { background: color-mix(in srgb, var(--wg-accent) 10%, transparent); }
      .wg-detail-row:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: -2px; }
      .wg-detail-empty { color: var(--wg-muted); font-size: 12px; padding: 4px 2px; }
      .wg-detail-sec-head { display: flex; align-items: center; gap: 6px; height: 20px; color: var(--wg-muted);
        font-size: 11.5px; user-select: none; }
      .wg-detail-files { display: flex; flex-direction: column; gap: 1px; }
      .wg-btn { height: 28px; padding: 0 12px; border-radius: 7px; border: 1px solid var(--wg-line);
        background: var(--wg-card); color: var(--wg-fg); font-size: 12px; cursor: pointer; white-space: nowrap;
        transition: transform 160ms cubic-bezier(.23, 1, .32, 1); }
      .wg-btn:hover:not(:disabled) { border-color: var(--wg-accent); }
      .wg-btn:disabled { opacity: .6; cursor: default; }
      .wg-btn:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: 1px; }
      .wg-btn:active:not(:disabled) { transform: scale(.97); }
      .wg-btn-primary { background: var(--wg-primary); border-color: var(--wg-primary); color: #fff; }
      .wg-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--wg-primary) 86%, #000); border-color: color-mix(in srgb, var(--wg-primary) 86%, #000); }
      /* A disabled primary reads as unavailable, not as a washed-out enabled one:
         ghost fill + muted label instead of 45%-opacity white-on-blue. */
      .wg-btn-primary:disabled { background: var(--wg-card); border-color: var(--wg-line);
        color: var(--wg-muted); opacity: 1; }
      .wg-btn-violet { border-color: color-mix(in srgb, var(--wg-violet) 45%, var(--wg-line)); color: var(--wg-violet);
        background: color-mix(in srgb, var(--wg-violet) 9%, var(--wg-card)); }
      .wg-btn-violet:hover:not(:disabled) { background: color-mix(in srgb, var(--wg-violet) 18%, var(--wg-card)); }
      .wg-listcard { border: 1px solid var(--wg-line); border-radius: 10px; background: var(--wg-card); }
      .wg-hidden { margin-top: 14px; border: 1px solid var(--wg-line); border-radius: 10px; background: var(--wg-card); padding: 10px 14px; }
      .wg-hidden-head { font-weight: 600; margin-bottom: 4px; }
      .wg-hidden-row { display: flex; align-items: center; gap: 10px; padding: 4px 0; min-width: 0; }
      .wg-card { display: flex; flex-direction: column; min-width: 0; height: 100%; padding: 12px;
        border: 1px solid var(--wg-line); border-radius: 10px; background: var(--wg-card); position: relative;
        transition: transform 200ms cubic-bezier(.23, 1, .32, 1), background .15s ease, border-color .15s ease; }
      .wg-card::before { content: ''; position: absolute; left: 0; top: 12px; bottom: 12px; width: 3px;
        border-radius: 0 3px 3px 0; background: transparent; }
      .wg-card[data-state="dirty"] { border-color: color-mix(in srgb, var(--wg-warn) 58%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-warn) 8%, var(--wg-card)); }
      .wg-card[data-state="dirty"]::before { background: var(--wg-warn); }
      .wg-card[data-state="behind"] { border-color: color-mix(in srgb, var(--wg-accent) 62%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-accent) 9%, var(--wg-card)); }
      .wg-card[data-state="behind"]::before { background: var(--wg-accent); }
      .wg-card[data-state="ahead"] { border-color: color-mix(in srgb, var(--wg-ok) 58%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-ok) 8%, var(--wg-card)); }
      .wg-card[data-state="ahead"]::before { background: var(--wg-ok); }
      .wg-card[data-state="conflict"] { border-color: color-mix(in srgb, var(--wg-danger) 62%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-danger) 8%, var(--wg-card)); }
      .wg-card[data-state="conflict"]::before { background: var(--wg-danger); }
      .wg-card[data-behind="1"][data-state="dirty"] { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--wg-accent) 32%, transparent); }
      .wg-card[data-selected="1"] { border-color: var(--wg-accent);
        box-shadow: 0 0 0 1px var(--wg-accent), 0 8px 22px color-mix(in srgb, var(--wg-accent) 22%, transparent); }
      .wg-card:hover { border-color: color-mix(in srgb, var(--wg-accent) 45%, var(--wg-line)); }
      .wg-state-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--wg-line); }
      .wg-card[data-state="dirty"] .wg-state-dot { background: var(--wg-warn); }
      .wg-card[data-state="behind"] .wg-state-dot { background: var(--wg-accent); }
      .wg-card[data-state="ahead"] .wg-state-dot { background: var(--wg-ok); }
      .wg-card[data-state="conflict"] .wg-state-dot { background: var(--wg-danger); }
      .wg-row { display: flex; align-items: flex-start; gap: 12px; padding: 12px 14px; }
      .wg-ws-row { border-top: 1px solid var(--wg-line); }
      .wg-ws-row:first-child { border-top: 0; }
      .wg-path { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; color: var(--wg-muted);
        word-break: break-all; }
      .wg-badge { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border-radius: 999px;
        border: 1px solid var(--wg-line); font-size: 11px; color: var(--wg-muted); white-space: nowrap; }
      .wg-badge-ok { color: var(--wg-ok); border-color: color-mix(in srgb, var(--wg-ok) 40%, transparent); }
      .wg-badge-warn { color: var(--wg-warn); border-color: color-mix(in srgb, var(--wg-warn) 40%, transparent); }
      .wg-chip { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; font-size: 11.5px; color: var(--wg-muted);
        white-space: nowrap; }
      .wg-chip-warn { color: var(--wg-warn); }
      .wg-spinner { flex: 0 0 auto; width: 11px; height: 11px; border-radius: 50%;
        border: 1.5px solid color-mix(in srgb, var(--wg-accent) 30%, transparent);
        border-top-color: var(--wg-accent); animation: wg-spin 700ms linear infinite; }
      @keyframes wg-spin { to { transform: rotate(360deg); } }
      .wg-chip-on { height: 17px; padding: 0 6px; border-radius: 999px; font-variant-numeric: tabular-nums; }
      .wg-chip-ahead.wg-chip-on { color: var(--wg-ok); background: color-mix(in srgb, var(--wg-ok) 15%, transparent); }
      .wg-chip-behind.wg-chip-on { color: var(--wg-accent); background: color-mix(in srgb, var(--wg-accent) 15%, transparent); }
      .wg-chip-files.wg-chip-on { color: var(--wg-warn); background: color-mix(in srgb, var(--wg-warn) 15%, transparent); }
      /* Last-update recency: a five-step meter plus the relative label. The ink
         fades from a fresh green to a cold grey, so a card nobody has touched in
         weeks reads as faded before the number is parsed. */
      .wg-recency { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto;
        font-size: 11px; line-height: 1; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .wg-recency-meter { display: inline-flex; align-items: center; gap: 2px; height: 8px; color: inherit; }
      .wg-recency-seg { width: 3.5px; height: 8px; border-radius: 1.6px; background: var(--wg-rec-off); }
      .wg-recency-on { background: currentColor; }
      .wg-recency[data-b="0"] { color: var(--wg-rec-0); }
      .wg-recency[data-b="1"] { color: var(--wg-rec-1); }
      .wg-recency[data-b="2"] { color: var(--wg-rec-2); }
      .wg-recency[data-b="3"] { color: var(--wg-rec-3); }
      .wg-recency[data-b="4"] { color: var(--wg-rec-t4); }
      .wg-recency[data-b="5"] { color: var(--wg-rec-t5); }
      .wg-recency[data-b="4"] .wg-recency-meter { color: var(--wg-rec-4); }
      .wg-recency[data-b="5"] .wg-recency-meter { color: var(--wg-rec-5); }
      .wg-updated { font-size: 11px; color: var(--wg-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
      .wg-behind { display: inline-flex; align-items: center; flex: 0 0 auto; height: 18px; padding: 0 7px;
        border-radius: 999px; font-size: 10.5px; white-space: nowrap; color: var(--wg-accent);
        background: color-mix(in srgb, var(--wg-accent) 15%, transparent);
        border: 1px solid color-mix(in srgb, var(--wg-accent) 45%, transparent); }
      .wg-col-head { display: flex; flex-direction: column; }
      /* One-click sync: five-dot stage strip per card, one aggregate bar in the
         header. Both read the same job snapshot, so they can never disagree. */
      .wg-sync-steps { display: flex; align-items: center; gap: 7px; height: 16px; margin: 2px 0 6px;
        font-size: 10px; color: var(--wg-muted); white-space: nowrap; overflow: hidden; }
      .wg-sync-step { display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
      .wg-sync-step[data-status="active"] { color: var(--wg-accent); }
      .wg-sync-step[data-status="done"] { color: color-mix(in srgb, var(--wg-ok) 78%, var(--wg-fg)); }
      .wg-sync-step[data-status="failed"] { color: var(--wg-danger); }
      .wg-sync-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--wg-line); }
      .wg-sync-step[data-status="active"] .wg-sync-dot { background: var(--wg-accent); animation: wg-pulse 900ms ease-in-out infinite; }
      .wg-sync-step[data-status="done"] .wg-sync-dot { background: var(--wg-ok); }
      .wg-sync-step[data-status="failed"] .wg-sync-dot { background: var(--wg-danger); }
      .wg-sync-step[data-status="skipped"] .wg-sync-dot { background: transparent; border: 1px solid var(--wg-line); }
      .wg-sync-time { margin-left: auto; flex: 0 0 auto; font-variant-numeric: tabular-nums; }
      @keyframes wg-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
      .wg-sync { display: inline-flex; align-items: center; gap: 7px; flex: 0 0 auto; font-size: 11.5px;
        color: var(--wg-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
      .wg-sync-bar { position: relative; width: 84px; height: 6px; border-radius: 999px; overflow: hidden;
        background: color-mix(in srgb, var(--wg-line) 70%, transparent); }
      .wg-sync-fill { position: absolute; inset: 0 auto 0 0; border-radius: inherit; background: var(--wg-accent);
        transition: width 220ms cubic-bezier(.23, 1, .32, 1); }
      .wg-sync[data-status="done"] .wg-sync-fill { background: var(--wg-ok); }
      .wg-sync-label { color: var(--wg-fg); }
      /* While a job is running, the card's own actions would race the pipeline. */
      .wg-card[data-sync="active"] .wg-icon-btn, .wg-card[data-sync="active"] .wg-btn,
      .wg-card[data-sync="active"] .wg-sparkle, .wg-card[data-sync="active"] .wg-branch-btn {
        opacity: .45; pointer-events: none; }
      .wg-col-line1 { display: flex; align-items: center; gap: 8px; min-width: 0; height: 22px; overflow: hidden; }
      .wg-repo-name { font-weight: 600; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-col-line { display: flex; align-items: center; gap: 8px; min-width: 0; height: 18px; overflow: hidden;
        font-size: 11.5px; color: var(--wg-muted); }
      .wg-remote { display: flex; align-items: center; gap: 6px; height: 16px; min-width: 0; overflow: hidden;
        color: var(--wg-muted); font-size: 10.5px; opacity: .9;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
      .wg-remote-label { flex: 0 0 auto; opacity: .75; }
      .wg-remote-track { flex: 1 1 auto; min-width: 0; overflow: hidden; position: relative; }
      .wg-remote-track::after { content: ''; position: absolute; top: 0; right: 0; bottom: 0; width: 16px;
        background: linear-gradient(to right, transparent, var(--wg-card)); pointer-events: none; }
      .wg-remote-text { display: inline-block; white-space: nowrap; will-change: transform; }
      @keyframes wg-marquee { from { transform: translateX(0); } to { transform: translateX(var(--wg-shift, 0px)); } }
      .wg-ws-tag, .wg-commit { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-branch-btn { display: inline-flex; align-items: center; gap: 3px; height: 20px; max-width: 130px; padding: 0 7px;
        border-radius: 999px; border: 1px solid var(--wg-line); background: transparent; color: var(--wg-muted);
        font-size: 11px; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-branch-btn:hover { border-color: var(--wg-accent); color: var(--wg-fg); }
      .wg-commit-box { position: relative; margin-top: 8px; }
      .wg-msg { width: 100%; height: 64px; resize: none; padding: 7px 40px 7px 9px; border-radius: 8px;
        border: 1px solid var(--wg-line); background: var(--wg-bg); color: var(--wg-fg);
        font: 12px/1.45 ui-monospace, SFMono-Regular, Consolas, monospace; }
      .wg-msg:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: -1px; }
      .wg-sparkle { position: absolute; top: 4px; right: 4px; width: 28px; height: 28px; padding: 0; border: 0;
        border-radius: 6px; background: transparent; color: var(--wg-violet); font-size: 15px; cursor: pointer; }
      .wg-sparkle:hover:not(:disabled) { background: color-mix(in srgb, var(--wg-violet) 16%, transparent); }
      .wg-sparkle:disabled { opacity: .45; cursor: default; }
      /* Generation feedback: a shimmer stands in for the textarea that does not
         exist yet, and a violet outline marks a card whose message is about to
         be replaced. Both are decoration; the header chip carries the status
         text for screen readers. */
      .wg-msg-skeleton { position: relative; display: flex; align-items: center; justify-content: center;
        width: 100%; height: 64px; overflow: hidden; border-radius: 8px;
        border: 1px solid color-mix(in srgb, var(--wg-violet) 38%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-violet) 6%, var(--wg-bg));
        color: var(--wg-violet); font-size: 11.5px; }
      .wg-msg-skeleton::after { content: ''; position: absolute; top: 0; bottom: 0; left: 0; width: 55%;
        background: linear-gradient(100deg, transparent,
          color-mix(in srgb, var(--wg-violet) 18%, transparent), transparent);
        animation: wg-shimmer 1.3s ease-in-out infinite; pointer-events: none; }
      .wg-msg-skeleton > span { position: relative; z-index: 1; }
      @keyframes wg-shimmer { from { transform: translateX(-130%); } to { transform: translateX(260%); } }
      .wg-msg-live { border-color: color-mix(in srgb, var(--wg-violet) 48%, var(--wg-line)); }
      .wg-chip-busy { color: var(--wg-violet); }
      .wg-spinner-violet { border-color: color-mix(in srgb, var(--wg-violet) 30%, transparent);
        border-top-color: var(--wg-violet); }
      .wg-spinner-xs { width: 9px; height: 9px; border-width: 1.2px; }
      .wg-btn-busy { display: inline-flex; align-items: center; gap: 6px; }
      .wg-btn.wg-btn-busy:disabled { opacity: .8; cursor: progress; }
      .wg-commit-row { display: flex; gap: 6px; margin-top: 6px; }
      .wg-commit-main { flex: 1 1 auto; height: 28px; border-radius: 7px 0 0 7px; }
      .wg-commit-caret { flex: 0 0 28px; height: 28px; padding: 0; border-radius: 0 7px 7px 0;
        border: 1px solid var(--wg-accent); border-left: 0; background: var(--wg-accent); color: #fff; cursor: pointer; }
      .wg-commit-caret:disabled { background: var(--wg-line); border-color: var(--wg-line);
        color: var(--wg-muted); cursor: default; }
      .wg-commit-row .wg-btn-primary { border-radius: 7px; }
      .wg-files { margin: 8px 0 0; padding: 0; list-style: none; flex: 1 1 auto; min-height: 120px; overflow: auto;
        border-top: 1px dashed var(--wg-line); }
      .wg-files-empty { display: flex; align-items: center; justify-content: center; flex: 1 1 auto; min-height: 80px;
        margin-top: 8px; border-top: 1px dashed var(--wg-line); color: var(--wg-muted); font-size: 11.5px; }
      .wg-sec-head { display: flex; align-items: center; gap: 6px; height: 24px; padding: 0 2px; cursor: pointer;
        color: var(--wg-muted); font-size: 11.5px; user-select: none; border-radius: 5px; }
      .wg-sec-head:hover { color: var(--wg-fg); }
      .wg-sec-head:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: -2px; }
      .wg-sec-caret { width: 10px; text-align: center; }
      .wg-sec-actions { margin-left: auto; display: flex; gap: 2px; opacity: 0; }
      .wg-sec-head:hover .wg-sec-actions, .wg-sec-head:focus-within .wg-sec-actions { opacity: 1; }
      .wg-sec-count { display: inline-flex; align-items: center; height: 16px; padding: 0 6px; border-radius: 999px;
        font-size: 10.5px; margin-left: 4px; font-variant-numeric: tabular-nums; }
      .wg-sec-count-staged { color: var(--wg-ok); background: color-mix(in srgb, var(--wg-ok) 15%, transparent); }
      .wg-sec-count-changes { color: var(--wg-warn); background: color-mix(in srgb, var(--wg-warn) 15%, transparent); }
      .wg-sec-count-conflicts { color: var(--wg-danger); background: color-mix(in srgb, var(--wg-danger) 15%, transparent); }
      .wg-file { display: flex; align-items: center; gap: 6px; height: 22px; padding: 0 2px; border-radius: 5px;
        cursor: default; font-size: 11.5px; min-width: 0; }
      .wg-file:hover, .wg-file:focus-within { background: color-mix(in srgb, var(--wg-accent) 10%, transparent); }
      .wg-file:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: -2px; }
      .wg-file-status { flex: 0 0 12px; text-align: center; color: var(--wg-accent); font-family: ui-monospace, Consolas, monospace;
        font-weight: 600; }
      .wg-file-status-conflict { color: var(--wg-danger); }
      .wg-file-status-modified { color: var(--wg-warn); }
      .wg-file-status-added { color: var(--wg-ok); }
      .wg-file-status-deleted { color: var(--wg-danger); }
      .wg-file-status-renamed { color: var(--wg-violet); }
      .wg-file-stat-add { color: var(--wg-ok); }
      .wg-file-stat-del { color: var(--wg-danger); }
      .wg-file-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
      .wg-file-dir { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--wg-muted); font-size: 11px; }
      .wg-file-stat { flex: 0 0 auto; color: var(--wg-muted); font-size: 10.5px; white-space: nowrap; }
      .wg-file-actions { flex: 0 0 auto; display: none; gap: 1px; }
      .wg-file:hover .wg-file-actions, .wg-file:focus-within .wg-file-actions { display: flex; }
      .wg-icon-btn { width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: transparent;
        color: var(--wg-muted); cursor: pointer; display: flex; align-items: center; justify-content: center;
        font-size: 13px; line-height: 1; }
      .wg-icon-btn:hover { background: color-mix(in srgb, var(--wg-fg) 12%, transparent); color: var(--wg-fg); }
      .wg-icon-btn:focus-visible { outline: 2px solid var(--wg-accent); }
      .wg-icon-btn:disabled { opacity: .45; cursor: default; }
      .wg-repo-action { flex: 0 0 auto; width: 22px; height: 20px; font-size: 14px; }
      .wg-terminal-btn { flex: 0 0 auto; width: 22px; height: 20px; }
      .wg-icon-btn-warn { color: var(--wg-warn); }
      .wg-icon-btn-ok { color: var(--wg-ok); }
      .wg-icon-btn-accent { color: var(--wg-accent); }
      .wg-seq { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
      .wg-seq-badge { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; border-radius: 999px;
        font-size: 10.5px; white-space: nowrap; color: var(--wg-danger);
        background: color-mix(in srgb, var(--wg-danger) 14%, transparent);
        border: 1px solid color-mix(in srgb, var(--wg-danger) 45%, transparent); }
      .wg-seq-btn { width: auto; padding: 0 6px; height: 18px; font-size: 11px; border-radius: 5px; }
      .wg-seq-abort { color: var(--wg-danger); }
      .wg-seq-abort:hover:not(:disabled) { color: var(--wg-danger); background: color-mix(in srgb, var(--wg-danger) 14%, transparent); }
      .wg-seq-continue { color: var(--wg-ok); }
      .wg-seq-continue:hover:not(:disabled) { color: var(--wg-ok); background: color-mix(in srgb, var(--wg-ok) 14%, transparent); }
      .wg-batch-note { flex: 0 0 auto; padding: 6px 20px; font-size: 12px; color: var(--wg-muted);
        border-bottom: 1px solid var(--wg-line); background: color-mix(in srgb, var(--wg-accent) 5%, transparent);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-skel { display: grid; grid-auto-flow: column; gap: ${GAP}px; height: 100%; align-items: start;
        grid-auto-columns: calc((100% - 3 * ${GAP}px) / 4); }
      .wg-skel-card { display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: 10px;
        border: 1px solid var(--wg-line); background: var(--wg-card); }
      .wg-skel-line { height: 12px; border-radius: 6px; background: color-mix(in srgb, var(--wg-line) 70%, transparent);
        animation: wg-pulse 1.4s ease-in-out infinite; }
      .wg-skel-line.short { width: 45%; }
      .wg-skel-line.tall { height: 64px; }
      .wg-skel-line.grow { flex: 0 0 auto; min-height: 104px; }
      .wg-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
        overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
      .wg-btn-sync { display: inline-flex; align-items: center; gap: 6px; }
      .wg-btn-rec { color: var(--wg-danger); border-color: color-mix(in srgb, var(--wg-danger) 55%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-danger) 8%, var(--wg-card)); }
      .wg-perf-note { color: var(--wg-fg); background: color-mix(in srgb, var(--wg-violet) 7%, transparent); }
      .wg-dialog.wg-dialog-perf { width: min(680px, 92%); }
      .wg-perf-pre { max-height: 46vh; overflow: auto; margin: 0 0 10px; padding: 10px 12px; border-radius: 8px;
        border: 1px solid var(--wg-line); background: var(--wg-bg); color: var(--wg-fg);
        font: 11px/1.55 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre; }
      .wg-perf-path { font-size: 11px; color: var(--wg-muted); margin-bottom: 6px; word-break: break-all; }
      .wg-status { height: 18px; margin-top: 6px; font-size: 11.5px; line-height: 18px; overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap; }
      .wg-status-error { color: var(--wg-danger); }
      .wg-status-ok { color: var(--wg-ok); }
      .wg-error { margin-top: 8px; font-size: 12px; color: var(--wg-danger); }
      .wg-empty { padding: 40px 0; text-align: center; color: var(--wg-muted); }
      .wg-section-hint { margin: 0 0 10px; color: var(--wg-muted); font-size: 12px; }
      .wg-picker-title { margin: 0 0 12px; font-size: 14px; font-weight: 600; color: var(--wg-fg); }
      .wg-config { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 10px 12px;
        margin-bottom: 14px; border-radius: 9px;
        border: 1px solid color-mix(in srgb, var(--wg-accent) 35%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-accent) 6%, var(--wg-card)); }
      .wg-config-title { font-size: 12.5px; font-weight: 600; color: var(--wg-fg); }
      .wg-config-label { font-size: 12px; color: var(--wg-muted); }
      .wg-config-hint { font-size: 11.5px; color: var(--wg-muted); }
      .wg-select { height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--wg-line);
        background: var(--wg-card); color: var(--wg-fg); font-size: 12px; cursor: pointer; }
      .wg-select:focus-visible { outline: 2px solid var(--wg-accent); outline-offset: 1px; }
      .wg-sched { position: relative; display: inline-flex; align-items: center; }
      .wg-sched-btn { width: 28px; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
      .wg-sched-btn[data-on="true"] { color: var(--wg-accent);
        border-color: color-mix(in srgb, var(--wg-accent) 45%, var(--wg-line));
        background: color-mix(in srgb, var(--wg-accent) 8%, var(--wg-card)); }
      .wg-pop { position: absolute; top: calc(100% + 6px); right: 0; z-index: 50; width: 288px;
        padding: 10px 12px; border-radius: 9px; border: 1px solid var(--wg-line); background: var(--wg-card);
        box-shadow: 0 10px 28px rgba(0, 0, 0, .22); }
      .wg-pop-title { font-size: 12px; font-weight: 600; margin: 0 0 8px; color: var(--wg-fg); }
      .wg-pop-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 12px; color: var(--wg-fg); }
      .wg-pop-row input[type="checkbox"] { width: 14px; height: 14px; margin: 0; accent-color: var(--wg-primary); cursor: pointer; }
      .wg-pop-row label { cursor: pointer; }
      .wg-pop-note { font-size: 11px; line-height: 1.55; color: var(--wg-muted); margin-top: 6px; }
      .wg-pop-note-warn { color: var(--wg-warn); }
      .wg-menu { position: fixed; z-index: 60; min-width: 200px; max-width: 320px; padding: 4px; border-radius: 8px;
        border: 1px solid var(--wg-line); background: var(--wg-card); box-shadow: 0 8px 24px rgba(0, 0, 0, .22); }
      .wg-menu-item { display: flex; align-items: center; gap: 8px; height: 26px; padding: 0 9px; border-radius: 5px;
        font-size: 12px; color: var(--wg-fg); cursor: pointer; white-space: nowrap; }
      .wg-menu-item:hover, .wg-menu-item:focus-visible { background: color-mix(in srgb, var(--wg-accent) 16%, transparent); outline: none; }
      .wg-menu-item[aria-disabled="true"] { opacity: .45; pointer-events: none; }
      .wg-menu-danger { color: var(--wg-danger); }
      .wg-menu-sep { height: 1px; margin: 4px 2px; background: var(--wg-line); }
      .wg-overlay { position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center;
        background: rgba(0, 0, 0, .35); }
      .wg-dialog { width: min(460px, 84%); padding: 16px; border-radius: 10px; border: 1px solid var(--wg-line);
        background: var(--wg-card); box-shadow: 0 12px 32px rgba(0, 0, 0, .3); }
      .wg-dialog-title { font-size: 13px; font-weight: 600; margin: 0 0 8px; }
      .wg-dialog-body { font-size: 12px; color: var(--wg-muted); margin-bottom: 12px; max-height: 220px; overflow: auto; }
      .wg-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .wg-dialog-danger { background: var(--wg-danger); border-color: var(--wg-danger); color: #fff; }
      .wg-drawer-mask { position: fixed; inset: 0; z-index: 30; background: rgba(0, 0, 0, .25); }
      .wg-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 31; width: min(720px, 64%);
        display: flex; flex-direction: column; border-left: 1px solid var(--wg-line); background: var(--wg-bg);
        box-shadow: -8px 0 24px rgba(0, 0, 0, .18); }
      .wg-drawer-head { flex: 0 0 auto; display: flex; align-items: center; gap: 10px; padding: 12px 14px;
        border-bottom: 1px solid var(--wg-line); }
      .wg-drawer-title { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wg-drawer-body { flex: 1 1 auto; min-height: 0; overflow: auto; }
      .wg-diff { font: 11.5px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
      .wg-diff-line { display: flex; align-items: flex-start; white-space: pre; }
      .wg-diff-no { flex: 0 0 44px; padding-right: 8px; text-align: right; color: var(--wg-muted); user-select: none;
        border-right: 1px solid var(--wg-line); }
      .wg-diff-text { flex: 1 1 auto; padding-left: 8px; white-space: pre-wrap; word-break: break-all; }
      .wg-diff-add { background: color-mix(in srgb, var(--wg-ok) 16%, transparent); }
      .wg-diff-del { background: color-mix(in srgb, var(--wg-danger) 16%, transparent); }
      .wg-diff-hunk { color: var(--wg-accent); }
      .wg-diff-meta { color: var(--wg-muted); }
      .wg-history { padding: 4px 0; }
      .wg-history-item { padding: 8px 14px; border-top: 1px solid var(--wg-line); }
      .wg-history-item:first-child { border-top: 0; }
      .wg-history-subject { font-size: 12.5px; }
      .wg-history-meta { font-size: 11px; color: var(--wg-muted); margin-top: 2px; }
      :root { --wg-bg: #ffffff; --wg-card: #ffffff; --wg-fg: #1f2328; --wg-muted: #6b7280; --wg-line: #e5e7eb;
        --wg-accent: #3b82f6; --wg-primary: #2563eb; --wg-ok: #15803d; --wg-warn: #b45309; --wg-danger: #b91c1c; --wg-violet: #7c3aed;
        --wg-rec-0: #197b4a; --wg-rec-1: #279165; --wg-rec-2: #24604a; --wg-rec-3: #4e6974;
        --wg-rec-4: #707f8f; --wg-rec-5: #97a1aa; --wg-rec-t4: #5f6a76; --wg-rec-t5: #6b7280;
        --wg-rec-off: #e3e7ec; }
      [data-theme="dark"] { --wg-bg: #17181a; --wg-card: #1e1f22; --wg-fg: #e6e7e9; --wg-muted: #9aa0a6;
        --wg-line: #2c2e33; --wg-accent: #5b9cff; --wg-primary: #2563eb; --wg-ok: #4ade80; --wg-warn: #fbbf24; --wg-danger: #f87171;
        --wg-violet: #a78bfa;
        --wg-rec-0: #4ade80; --wg-rec-1: #34d399; --wg-rec-2: #2f9e6e; --wg-rec-3: #7d93a3;
        --wg-rec-4: #8a95a3; --wg-rec-5: #93a0ad; --wg-rec-t4: #a3aeb9; --wg-rec-t5: #9aa0a6;
        --wg-rec-off: #33363b; }
      @media (prefers-color-scheme: dark) {
        :root:not([data-theme="light"]) { --wg-bg: #17181a; --wg-card: #1e1f22; --wg-fg: #e6e7e9; --wg-muted: #9aa0a6;
          --wg-line: #2c2e33; --wg-accent: #5b9cff; --wg-primary: #2563eb; --wg-ok: #4ade80; --wg-warn: #fbbf24; --wg-danger: #f87171;
          --wg-violet: #a78bfa;
          --wg-rec-0: #4ade80; --wg-rec-1: #34d399; --wg-rec-2: #2f9e6e; --wg-rec-3: #7d93a3;
          --wg-rec-4: #8a95a3; --wg-rec-5: #93a0ad; --wg-rec-t4: #a3aeb9; --wg-rec-t5: #9aa0a6;
          --wg-rec-off: #33363b; }
      }
      @media (prefers-reduced-motion: reduce) { .wg-card, .wg-btn { transition: none; }
        .wg-skel-line { animation: none; }
        .wg-spinner, .wg-msg-skeleton::after { animation: none; }
        .wg-sync-step[data-status="active"] .wg-sync-dot { animation: none; }
        .wg-sync-fill { transition: none; } }
    `;

    let styleInjected = false;
    function injectStyle() {
      if (styleInjected) return;
      styleInjected = true;
      try {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-workaround-git';
        tag.textContent = CSS;
        document.head.appendChild(tag);
      } catch {
        styleInjected = false;
      }
    }

    async function call(path, init) {
      const response = await fetch(API + path, {
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        ...init,
      });
      const text = await response.text();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        const hint = response.status === 404
          ? '面板 API 未挂载：host 半没有注册 /workaround-git 路由（重启 dsh 后再试）'
          : `HTTP ${response.status}: 响应不是 JSON`;
        throw new Error(hint);
      }
      if (!payload || payload.ok !== true) {
        const detail = payload && payload.error ? payload.error.message : `HTTP ${response.status}`;
        const error = new Error(detail || 'request failed');
        error.code = payload && payload.error ? payload.error.code : 'http-error';
        throw error;
      }
      return payload.data;
    }

    function postInit(body) {
      return { method: 'POST', body: JSON.stringify(body) };
    }

    /** Preferred number of cards per screen, fixed once the user picks it. */
    function readColumns() {
      try {
        const stored = Number.parseInt(localStorage.getItem(COLUMNS_KEY) ?? '', 10);
        if (Number.isFinite(stored)) return Math.max(1, Math.min(MAX_COLUMNS, stored));
      } catch { /* noop */ }
      return DEFAULT_COLUMNS;
    }

    function storeColumns(count) {
      try { localStorage.setItem(COLUMNS_KEY, String(count)); } catch { /* noop */ }
    }

    /** `HH:MM:SS` for the header's "last refreshed" label. */
    function clockStamp(date) {
      const pad = (value) => String(value).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }

    /** One line describing the last automatic run, used by the gear popover. */
    function autoRunSummary(run) {
      const outcome = run?.outcome ?? '';
      if (outcome === 'ran') return `${run.okCount} 同步 / ${run.skippedCount} 跳过 / ${run.failedCount} 失败`;
      if (outcome === 'skipped-idle') return '没有需要同步的仓库';
      if (outcome === 'no-repos') return '没有托管仓库';
      if (outcome === 'disabled') return '周期同步当时是关闭的';
      if (outcome === 'busy') return '上一次还没跑完';
      if (outcome === 'stopped') return '定时器已停止';
      return run?.message || '自动同步出错';
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        try {
          const area = document.createElement('textarea');
          area.value = text;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(area);
          return ok;
        } catch {
          return false;
        }
      }
    }

    /**
     * Does this card carry a next action?
     *
     * Conflict or an in-progress sequencer, uncommitted files, and a difference
     * against the remote (ahead or behind) all count; a row that failed to read
     * counts too — silence is not "clean". The strip sorts on this one boolean,
     * so a card with work to do never sits behind a row of empty cards, and an
     * empty card costs nothing until you scroll for it.
     */
    function repoNeedsAction(repo) {
      if (repo.ok === false || repo.error) return true;
      const conflicts = repo.groups?.conflicts?.length ?? repo.conflicted ?? 0;
      if (conflicts > 0 || repo.sequencer) return true;
      if (repo.dirty) return true;
      const files = (repo.groups?.staged?.length ?? repo.staged ?? 0)
        + (repo.groups?.changes?.length ?? repo.modified ?? 0);
      if (files > 0) return true;
      return (repo.ahead ?? 0) > 0 || (repo.behind ?? 0) > 0;
    }

    /**
     * Left-to-right card order, in two dimensions:
     *   1. cards that need action come before idle cards (`rank` 0 before 1);
     *   2. inside either group, the newest last commit comes first.
     *
     * Equal keys keep the host's workspace/repo order: Array#sort is stable.
     */
    function compareRepoCards(a, b) {
      return (a.rank - b.rank) || (lastCommitTime(b.repo) - lastCommitTime(a.repo));
    }

    /**
     * One card after a stage / unstage, predicted locally.
     *
     * The file row moves on the click frame instead of after a 40-90 ms round
     * trip; the server row replaces this one moments later, and a failed request
     * restores the row captured before the click. Only index-side actions are
     * predicted — commit, stash and conflict resolution change more than one
     * bucket and stay server-confirmed.
     */
    function applyStageChange(repo, { paths = [], all = false, unstage = false } = {}) {
      const groups = repo.groups ?? { staged: [], changes: [], conflicts: [] };
      const staged = [...(groups.staged ?? [])];
      const changes = [...(groups.changes ?? [])];
      const conflicts = groups.conflicts ?? [];
      const wanted = (file) => all === true || paths.includes(file.path);
      const put = (list, file) => {
        const index = list.findIndex((entry) => entry.path === file.path);
        if (index === -1) list.push(file);
        else list[index] = file;
      };
      const take = (list) => {
        const moved = [];
        for (let index = list.length - 1; index >= 0; index -= 1) {
          if (!wanted(list[index])) continue;
          moved.push(list.splice(index, 1)[0]);
        }
        return moved;
      };
      if (unstage) {
        for (const file of take(staged)) {
          const wasNew = file.untracked === true || file.index === 'A';
          put(changes, { ...file, index: '.', worktree: wasNew ? '?' : 'M', untracked: wasNew, conflicted: false });
        }
      } else {
        for (const file of take(changes)) {
          put(staged, {
            ...file,
            index: file.untracked ? 'A' : (file.index === '.' ? 'M' : file.index),
            worktree: '.',
            untracked: false,
            conflicted: false,
          });
        }
      }
      const total = staged.length + changes.length + conflicts.length;
      return {
        ...repo,
        groups: { staged, changes, conflicts },
        totals: { staged: staged.length, changes: changes.length, conflicts: conflicts.length },
        staged: staged.length,
        modified: changes.length,
        untracked: changes.filter((file) => file.untracked === true).length,
        conflicted: conflicts.length,
        dirty: total > 0,
      };
    }

    /**
     * Column count for the card strip: the preferred count on a wide body, fewer
     * as it narrows (a card never gets thinner than MIN_COLUMN). Measured on the
     * strip (not the viewport) so the sidebar width is excluded.
     */
    function useElementColumns(ref, phase, preferred = DEFAULT_COLUMNS, ready = true) {
      const clamp = (value) => Math.max(1, Math.min(MAX_COLUMNS, value));
      const [columns, setColumns] = React.useState(() => clamp(preferred));
      React.useEffect(() => {
        const element = ref.current;
        if (!element || typeof ResizeObserver === 'undefined') return undefined;
        const measure = () => {
          const width = element.clientWidth;
          // A sidebar page is usually narrow: one readable card beats two
          // 169px cards. Wider panes still honour the user's preferred count.
          const fit = width <= NARROW_BREAKPOINT ? 1 : Math.max(1, Math.floor((width + GAP) / (MIN_COLUMN + GAP)));
          const next = clamp(Math.min(preferred, fit));
          setColumns((previous) => (previous === next ? previous : next));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
      }, [ref, phase, preferred, ready]);
      return columns;
    }

    function icon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { flex: '0 0 auto' },
      },
        h('circle', { cx: 4, cy: 3.2, r: 1.8, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 4, cy: 12.8, r: 1.8, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 12, cy: 6.4, r: 1.8, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M4 5v6M4 4.9c0 3 8 0 8 1.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }));
    }

    /** Small terminal glyph (`>_`) for the per-repo "open terminal" button. */
    /**
     * Branch glyph for the header's panel mark. Identity, not an action: it sits
     * in a tinted tile, which is why it stays a line icon at the same weight as
     * the button glyphs instead of a filled logo.
     */
    function branchIcon() {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
        style: { flex: '0 0 auto' },
      },
      h('circle', { cx: 4, cy: 3.4, r: 1.7 }),
      h('circle', { cx: 4, cy: 12.6, r: 1.7 }),
      h('circle', { cx: 12, cy: 6.4, r: 1.7 }),
      h('path', { d: 'M4 5.1v5.8M12 8.1c0 2.3-1.9 3.1-4.4 3.4' }));
    }

    /**
     * Two chasing arrows for 完全同步 — an inline glyph rather than an emoji, so
     * it keeps the line-icon weight of the rest of the panel and inherits the
     * button's colour instead of the OS emoji font.
     */
    function syncIcon() {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flex: '0 0 auto' },
      },
      h('polyline', { points: '23 4 23 10 17 10' }),
      h('polyline', { points: '1 20 1 14 7 14' }),
      h('path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' }));
    }

    /** Clock glyph for the periodic-sync control: a timer, not a generic cog. */
    function clockIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flex: '0 0 auto' },
      },
      h('circle', { cx: 12, cy: 12, r: 9 }),
      h('polyline', { points: '12 7 12 12 15.5 14' }));
    }

    function terminalIcon() {
      return h('svg', {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true', style: { flex: '0 0 auto' },
      },
        h('path', { d: 'M2 3.2 5 6l-3 2.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M6.6 9h3.4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }));
    }

    function Badge({ tone, children }) {
      return h('span', { className: `wg-badge${tone ? ` wg-badge-${tone}` : ''}` }, children);
    }

    /** Card actions that cannot change git state, so they skip the re-read. */
    const NO_STATE_CHANGE = new Set(['open', 'terminal', 'copy', 'refresh']);

    const GIT_LABEL = { git: 'Git 仓库', contains: '含子仓库', none: '无 Git' };
    const SEQ_NAME = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '回滚' };
    const SEQ_BADGE = { merge: '合并中', rebase: '变基中', 'cherry-pick': '拣选中', revert: '回滚中' };
    const SEQ_CONTINUE = new Set(['rebase', 'cherry-pick', 'revert']);

    function displayStatus(file) {
      if (file.conflicted) return '!';
      if (file.untracked) return 'U';
      if (file.index && file.index !== '.' && file.index !== '?') return file.index;
      return file.worktree && file.worktree !== '.' ? file.worktree : 'M';
    }

    /** CSS tone for a file status letter (VS Code-ish colours). */
    function statusTone(file) {
      if (file.conflicted) return 'conflict';
      const status = displayStatus(file);
      if (status === 'A' || status === 'U' || status === '?') return 'added';
      if (status === 'D') return 'deleted';
      if (status === 'R' || status === 'C') return 'renamed';
      return 'modified';
    }

    const MINUTE_MS = 60 * 1000;
    /** Recency ladder in minutes — 1h / 6h / 1d / 7d / 30d, six buckets. */
    const RECENCY_STEPS = [60, 360, 1440, 10080, 43200].map((minutes) => minutes * MINUTE_MS);
    const pad2 = (value) => String(value).padStart(2, '0');

    /** `2026-12-14 14:29` in the machine's own zone, for the hover title. */
    function localMinute(epochSeconds) {
      const date = new Date(epochSeconds * 1000);
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
        + `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
    }

    /**
     * Recency of the last commit, shaped for the card's recency badge.
     *
     * Returns null when the repository has no commit, or when the host did not
     * send an absolute timestamp: an empty badge reads worse than no badge.
     */
    function recencyOf(lastCommit) {
      const at = Number(lastCommit?.at);
      if (!Number.isFinite(at) || at <= 0) return null;
      const age = Math.max(0, Date.now() - at * 1000);
      const minutes = Math.floor(age / MINUTE_MS);
      const days = Math.floor(age / (1440 * MINUTE_MS));
      let bucket = 0;
      while (bucket < RECENCY_STEPS.length && age >= RECENCY_STEPS[bucket]) bucket += 1;
      let label;
      if (minutes < 1) label = '刚刚';
      else if (minutes < 60) label = `${minutes} 分钟前`;
      else if (days < 1) label = `${Math.floor(age / (60 * MINUTE_MS))} 小时前`;
      else if (days < 30) label = `${days} 天前`;
      else if (days < 365) label = `${Math.floor(days / 30)} 个月前`;
      else label = `${Math.floor(days / 365)} 年前`;
      return { bucket, lit: 5 - bucket, label, title: `上次提交 ${localMinute(at)}` };
    }

    /** Last-commit epoch seconds; a missing or invalid stamp sorts last. */
    function lastCommitTime(repo) {
      const at = Number(repo?.lastCommit?.at);
      return Number.isFinite(at) && at > 0 ? at : 0;
    }

    function splitPath(value) {
      const slash = value.lastIndexOf('/');
      return slash === -1 ? { dir: '', name: value } : { dir: value.slice(0, slash + 1), name: value.slice(slash + 1) };
    }

    /**
     * One fixed-height line with the origin remote URL. Long URLs scroll
     * horizontally only while hovered; the row never grows because the
     * marquee moves the text, not the layout.
     */
    function RemoteLine({ remote }) {
      const textRef = React.useRef(null);
      const [shift, setShift] = React.useState(null);
      const label = remote?.name || 'origin';
      const url = remote?.url || '';
      const enter = () => {
        const element = textRef.current;
        if (!element) return;
        const track = element.parentElement;
        const distance = element.scrollWidth - (track ? track.clientWidth : 0);
        if (distance > 2) setShift(distance);
      };
      const leave = () => setShift(null);
      return h('div', { className: 'wg-remote', title: url ? `${label} ${url}` : undefined },
        url ? h('span', { className: 'wg-remote-label' }, label) : null,
        h('span', { className: 'wg-remote-track', onMouseEnter: enter, onMouseLeave: leave },
          h('span', {
            ref: textRef,
            className: 'wg-remote-text',
            style: shift === null ? undefined : { '--wg-shift': `-${shift}px`, animation: 'wg-marquee 5s ease-in-out infinite alternate' },
          }, url)));
    }

    function Menu({ menu, onClose }) {
      const ref = React.useRef(null);
      const [position, setPosition] = React.useState({ left: menu.x, top: menu.y });
      React.useEffect(() => {
        const element = ref.current;
        if (!element) return;
        const rect = element.getBoundingClientRect();
        const left = Math.max(8, Math.min(menu.x, (window.innerWidth || 1200) - rect.width - 8));
        const top = Math.max(8, Math.min(menu.y, (window.innerHeight || 800) - rect.height - 8));
        setPosition({ left, top });
      }, [menu]);
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose(); };
        const onDown = (event) => {
          if (ref.current && !ref.current.contains(event.target)) onClose();
        };
        window.addEventListener('keydown', onKey);
        window.addEventListener('mousedown', onDown, true);
        window.addEventListener('scroll', onClose, true);
        return () => {
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('mousedown', onDown, true);
          window.removeEventListener('scroll', onClose, true);
        };
      }, [onClose]);
      return h('div', { ref, className: 'wg-menu', role: 'menu', style: { left: position.left, top: position.top } },
        menu.items.map((item, index) => (item.sep
          ? h('div', { key: `sep-${index}`, className: 'wg-menu-sep' })
          : h('div', {
            key: item.label,
            role: 'menuitem',
            tabIndex: 0,
            className: `wg-menu-item${item.danger ? ' wg-menu-danger' : ''}`,
            title: item.title,
            'aria-disabled': item.disabled ? 'true' : undefined,
            onClick: () => { onClose(); item.onClick?.(); },
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onClose();
                item.onClick?.();
              }
            },
          }, item.label))));
    }

    /**
     * Keyboard contract for modal surfaces: focus moves inside on mount, Tab
     * cycles inside, Escape closes, and focus returns to the element that opened
     * it. Without this the dialog is aria-modal only for screen readers; a
     * keyboard user keeps tabbing through the dimmed card behind the overlay.
     */
    function useFocusTrap(ref, onClose) {
      const closeRef = React.useRef(onClose);
      closeRef.current = onClose;
      React.useEffect(() => {
        const node = ref.current;
        if (!node) return undefined;
        const previous = document.activeElement;
        const focusable = () => Array.from(node.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
          .filter((element) => !element.disabled && element.getClientRects().length > 0);
        const first = focusable()[0];
        if (first) first.focus();
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            closeRef.current?.();
            return;
          }
          if (event.key !== 'Tab') return;
          const items = focusable();
          if (items.length === 0) { event.preventDefault(); return; }
          const firstItem = items[0];
          const lastItem = items[items.length - 1];
          if (event.shiftKey && document.activeElement === firstItem) {
            event.preventDefault();
            lastItem.focus();
          } else if (!event.shiftKey && document.activeElement === lastItem) {
            event.preventDefault();
            firstItem.focus();
          }
        };
        document.addEventListener('keydown', onKeyDown);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          const restore = previous && previous.isConnected && previous.getClientRects().length > 0
            ? previous
            : previous?.closest?.('.wg-file')
              || previous?.closest?.('.wg-card')?.querySelector('button[aria-haspopup="menu"]')
              || null;
          if (restore && typeof restore.focus === 'function') restore.focus();
        };
      }, [ref]);
    }

    function ConfirmDialog({ dialog, onClose }) {
      const dialogRef = React.useRef(null);
      useFocusTrap(dialogRef, onClose);
      return h('div', { className: 'wg-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title },
        h('div', { className: 'wg-dialog', ref: dialogRef },
          h('h3', { className: 'wg-dialog-title' }, dialog.title),
          h('div', { className: 'wg-dialog-body' }, dialog.body),
          h('div', { className: 'wg-dialog-actions' },
            h('button', { className: 'wg-btn', onClick: onClose }, '取消'),
            h('button', {
              className: `wg-btn${dialog.danger ? ' wg-dialog-danger' : ' wg-btn-primary'}`,
              onClick: () => { onClose(); dialog.onConfirm?.(); },
            }, dialog.confirmLabel || '确定'))));
    }

    /**
     * The clock popover next to 完全同步: one switch and one interval.
     *
     * It renders from the server's `autoSync` block (`/api/state`), never from
     * local memory: a scheduler that paused itself after repeated failures has
     * to look switched off here too. A change saves and applies immediately —
     * waiting for the 10 s poll would leave the control visibly out of sync with
     * the timer that is actually armed.
     */
    function SchedulePopover({ value, saving, onChange, onClose }) {
      const ref = React.useRef(null);
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose(); };
        const onDown = (event) => {
          if (ref.current && !ref.current.contains(event.target)) onClose();
        };
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown, true);
        return () => {
          document.removeEventListener('keydown', onKey);
          document.removeEventListener('mousedown', onDown, true);
        };
      }, [onClose]);

      const enabled = value?.enabled === true;
      const minutes = value?.minutes ?? 15;
      const lastRun = value?.lastRun ?? null;
      const paused = value?.pausedReason ?? null;
      const lastText = lastRun === null
        ? '还没有跑过自动同步'
        : `上次自动同步 ${clockStamp(new Date(lastRun.at))}：${autoRunSummary(lastRun)}`;

      return h('div', { ref, className: 'wg-pop', role: 'dialog', 'aria-label': '周期完全同步设置' },
        h('div', { className: 'wg-pop-title' }, '周期完全同步'),
        h('div', { className: 'wg-pop-row' },
          h('input', {
            id: 'wg-sched-enable',
            type: 'checkbox',
            checked: enabled,
            disabled: saving,
            onChange: (event) => onChange({ enabled: event.target.checked }),
          }),
          h('label', { htmlFor: 'wg-sched-enable' }, '每隔一段时间自动完全同步')),
        h('div', { className: 'wg-pop-row' },
          h('span', null, '周期'),
          h('select', {
            className: 'wg-select',
            value: String(minutes),
            disabled: saving,
            'aria-label': '自动同步周期',
            onChange: (event) => onChange({ minutes: Number(event.target.value) }),
          }, [5, 15, 30, 60].map((option) => h('option', { key: option, value: String(option) }, `${option} 分钟`)))),
        h('div', { className: 'wg-pop-note' }, lastText),
        enabled && value?.nextRunAt
          ? h('div', { className: 'wg-pop-note' }, `下次约 ${clockStamp(new Date(value.nextRunAt))}`)
          : null,
        paused ? h('div', { className: 'wg-pop-note wg-pop-note-warn' }, paused) : null,
        h('div', { className: 'wg-pop-note' },
          '无人值守时会生成提交信息并推送；全部干净时不做任何事，DSH 关闭时停止。'));
    }

    /**
     * Fixed-width summary of one run, sorted by p95: the shape the dialog shows
     * and the copy button copies.
     */
    function formatPerfReport(report) {
      const spans = report?.spans ?? {};
      const names = Object.keys(spans).sort((a, b) => (spans[b]?.p95 ?? 0) - (spans[a]?.p95 ?? 0));
      const width = names.reduce((max, name) => Math.max(max, name.length), 22);
      const lines = [`${'span'.padEnd(width)}   n    p50    p95    max`];
      for (const name of names) {
        const span = spans[name];
        lines.push(
          `${name.padEnd(width)}`
          + `${String(span.count).padStart(4)}`
          + `${String(span.p50).padStart(7)}`
          + `${String(span.p95).padStart(7)}`
          + `${String(span.max).padStart(7)}`,
        );
      }
      if (names.length === 0) lines.push('(没有记录到任何 span：先在面板里点几下再结束)');
      const longTasks = report?.longTasks ?? { count: 0, max: 0 };
      lines.push('');
      lines.push(`long tasks > 50 ms: ${longTasks.count ?? 0}  (max ${longTasks.max ?? 0} ms)`);
      if (report?.context?.cards !== undefined) lines.push(`cards on screen: ${report.context.cards}`);
      const capturedAt = report?.capturedAt ? new Date(report.capturedAt) : null;
      lines.push(`captured: ${capturedAt && !Number.isNaN(capturedAt.getTime()) ? capturedAt.toLocaleString() : ''}`);
      return lines.join('\n');
    }

    /** Show one run's numbers and where they were saved; copy stays as fallback. */
    function PerfDialog({ result, onClose }) {
      const [copied, setCopied] = React.useState(false);
      return h('div', { className: 'wg-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '性能测量结果' },
        h('div', { className: 'wg-dialog wg-dialog-perf' },
          h('h3', { className: 'wg-dialog-title' }, '性能测量结果'),
          h('pre', { className: 'wg-perf-pre' }, result.text),
          result.saving
            ? h('div', { className: 'wg-perf-path' }, '正在保存…')
            : result.path
              ? h('div', { className: 'wg-perf-path' }, `已保存：${result.path}`)
              : h('div', { className: 'wg-perf-path wg-status-error' }, `保存失败：${result.error || '未知错误'}（数字仍可复制）`),
          result.path ? h('div', { className: 'wg-perf-path' }, '跟 agent 说一声「好了」就行。') : null,
          h('div', { className: 'wg-dialog-actions' },
            h('button', {
              className: 'wg-btn',
              onClick: async () => { setCopied(await copyText(result.text)); },
            }, copied ? '已复制' : '复制数字'),
            h('button', { className: 'wg-btn wg-btn-primary', onClick: onClose }, '关闭'))));
    }

    function DiffView({ text }) {
      const lines = String(text ?? '').split('\n');
      // `diff:requested` is stamped when the row is clicked, so this span covers
      // request + parse + first paint of the drawer — the freeze a big diff causes.
      React.useLayoutEffect(() => {
        const requestedAt = perfPoints.get('diff:requested');
        if (requestedAt !== undefined) {
          perfPoints.delete('diff:requested');
          perfRecord('diff:render', perfNow() - requestedAt, { lines: lines.length });
        }
      }, [text]);
      let oldNo = 0;
      let newNo = 0;
      return h('div', { className: 'wg-diff' }, lines.map((line, index) => {
        let className = 'wg-diff-line';
        let oldLabel = '';
        let newLabel = '';
        if (line.startsWith('@@')) {
          className += ' wg-diff-hunk';
          const match = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
          if (match) {
            oldNo = Number(match[1]) - 1;
            newNo = Number(match[2]) - 1;
          }
        } else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
          className += ' wg-diff-meta';
        } else if (line.startsWith('+')) {
          className += ' wg-diff-add';
          newNo += 1;
          newLabel = String(newNo);
        } else if (line.startsWith('-')) {
          className += ' wg-diff-del';
          oldNo += 1;
          oldLabel = String(oldNo);
        } else if (line.startsWith(' ')) {
          className += ' wg-diff-ctx';
          oldNo += 1;
          newNo += 1;
          oldLabel = String(oldNo);
          newLabel = String(newNo);
        }
        return h('div', { key: index, className },
          h('span', { className: 'wg-diff-no' }, oldLabel),
          h('span', { className: 'wg-diff-no' }, newLabel),
          h('span', { className: 'wg-diff-text' }, line));
      }));
    }

    function Drawer({ drawer, onClose }) {
      const drawerRef = React.useRef(null);
      useFocusTrap(drawerRef, onClose);
      return h('div', null,
        h('div', { className: 'wg-drawer-mask', onClick: onClose }),
        h('div', { className: 'wg-drawer', ref: drawerRef, role: 'dialog', 'aria-label': drawer.title },
          h('div', { className: 'wg-drawer-head' },
            h('span', { className: 'wg-drawer-title', title: drawer.title }, drawer.title),
            h('span', { className: 'wg-grow' }),
            h('button', { className: 'wg-btn', onClick: onClose }, '关闭')),
          h('div', { className: 'wg-drawer-body' },
            drawer.loading ? h('div', { className: 'wg-empty' }, '读取中…')
              : drawer.error ? h('div', { className: 'wg-empty wg-status-error' }, drawer.error)
                : drawer.kind === 'diff'
                  ? (drawer.text ? h(DiffView, { text: drawer.text }) : h('div', { className: 'wg-empty' }, '没有可显示的差异'))
                  : (drawer.commits.length > 0
                    ? h('div', { className: 'wg-history' }, drawer.commits.map((commit) => h('div', { key: commit.hash, className: 'wg-history-item' },
                      h('div', { className: 'wg-history-subject' }, commit.subject || '(no subject)'),
                      h('div', { className: 'wg-history-meta' }, `${commit.short} · ${commit.author} · ${commit.when}`))))
                    : h('div', { className: 'wg-empty' }, '这个文件还没有提交历史')))));
    }

    function WorkspacePicker({ workspaces, managed, hidden = [], onSave, onRestore, onBack, busy, columnsPreference, onColumnsChange, error }) {
      const managedPaths = new Set(managed.map((entry) => entry.path));
      const [selected, setSelected] = React.useState(() => new Set(managedPaths));
      React.useEffect(() => {
        setSelected(new Set(managed.map((entry) => entry.path)));
      }, [managed]);

      /**
       * Rows are dsh workspaces plus any managed workspace dsh no longer lists.
       * Without the second set, an entry removed from dsh (or whose folder was
       * deleted) still renders cards but has no row left to uncheck — the exact
       * state where the panel could not be trimmed any more.
       */
      const rows = React.useMemo(() => {
        const list = workspaces.slice();
        const known = new Set(list.map((workspace) => workspace.path));
        for (const entry of managed) {
          if (known.has(entry.path)) continue;
          known.add(entry.path);
          list.push({
            id: entry.id || '',
            path: entry.path,
            title: entry.title || entry.path,
            exists: false,
            git: 'none',
            repoCount: 0,
            repos: [],
            managedOnly: true,
          });
        }
        return list;
      }, [workspaces, managed]);

      const eligible = rows.filter((workspace) => !workspace.managedOnly && workspace.exists && workspace.git !== 'none');
      const toggle = (workspace) => {
        setSelected((previous) => {
          const next = new Set(previous);
          if (next.has(workspace.path)) next.delete(workspace.path);
          else next.add(workspace.path);
          return next;
        });
      };
      const picked = rows.filter((workspace) => selected.has(workspace.path));
      // A save may also *remove* entries, so "nothing selected" is a valid
      // change (clear the panel); an unchanged selection keeps it disabled.
      const changed = picked.length !== managed.length || picked.some((workspace) => !managedPaths.has(workspace.path));

      // The page header is an action bar without a title, so this sub-screen
      // names itself here instead of relying on a header that no longer has one.
      const title = h('h2', { className: 'wg-picker-title' }, '管理工作区');

      /**
       * The control bar lives at the top of the page, under the title: the
       * workspace list scrolls, and a footer put the primary action (save) and
       * the way back (返回面板) below the fold on long lists.
       */
      const controls = h('div', { className: 'wg-actions', style: { marginBottom: 14, display: 'flex', flexWrap: 'wrap', gap: 8 } },
        h('button', {
          className: 'wg-btn wg-btn-primary',
          disabled: busy || !changed,
          onClick: () => onSave(picked),
        }, busy ? '保存中…' : `保存管理列表（${picked.length}）`),
        h('button', {
          className: 'wg-btn',
          disabled: busy || eligible.length === 0,
          onClick: () => setSelected(new Set(eligible.map((workspace) => workspace.path))),
        }, '全选可用'),
        h('button', { className: 'wg-btn', disabled: busy, onClick: () => setSelected(new Set()) }, '清空'),
        managed.length > 0
          ? h('button', { className: 'wg-btn', disabled: busy, onClick: onBack }, '返回面板')
          : null);

      return h('div', null,
        title,
        error ? h('div', { className: 'wg-error', style: { marginBottom: 12 } }, error) : null,
        controls,
        h('div', { className: 'wg-config' },
          h('span', { className: 'wg-config-title' }, '显示设置'),
          h('label', { className: 'wg-config-label', htmlFor: 'wg-columns' }, '默认每屏显示项目数'),
          h('select', {
            id: 'wg-columns',
            className: 'wg-select',
            value: String(columnsPreference ?? DEFAULT_COLUMNS),
            disabled: busy,
            onChange: (event) => onColumnsChange(Number(event.target.value)),
          }, Array.from({ length: MAX_COLUMNS }, (_, index) => index + 1)
            .map((count) => h('option', { key: count, value: String(count) }, `${count} 个`))),
          h('span', { className: 'wg-config-hint' }, '窗口变窄时会自动减少到放得下的数量；设置会记住，立即生效。')),
        h('p', { className: 'wg-section-hint' },
          '卡片按仓库显示：一个工作区名下的每个仓库是一张独立卡片。移除单张卡片用卡片右上角 ⋯ 菜单里的「从面板移除」；取消勾选工作区会移除它名下所有卡片。选择会写进 ',
          h('code', null, '$DSH_HOME/workaround-git/managed.json'), '。'),
        h('div', { className: 'wg-listcard' }, rows.map((workspace) => {
          const managedRow = managedPaths.has(workspace.path);
          // Managed rows stay checkable even when the folder is gone or its
          // repository was removed; new rows still need to be valid before they
          // can be added.
          const disabled = !managedRow && (!workspace.exists || workspace.git === 'none');
          const checked = selected.has(workspace.path);
          return h('div', { key: workspace.path || workspace.id, className: 'wg-row wg-ws-row', style: { alignItems: 'center' } },
            h('input', {
              type: 'checkbox',
              checked,
              disabled: disabled || busy,
              onChange: () => toggle(workspace),
              'aria-label': `管理 ${workspace.title || workspace.path}`,
              style: { width: 15, height: 15, marginTop: 2, flex: '0 0 auto' },
            }),
            h('div', { className: 'wg-grow', style: { minWidth: 0 } },
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { fontWeight: 600 } }, workspace.title || workspace.path),
                workspace.managedOnly
                  ? h(Badge, { tone: 'warn' }, '不在 dsh 工作区中')
                  : !workspace.exists ? h(Badge, { tone: 'warn' }, '路径不存在')
                    : h(Badge, { tone: workspace.git === 'none' ? 'warn' : 'ok' },
                      workspace.git === 'none' ? GIT_LABEL.none
                        : workspace.git === 'git' ? GIT_LABEL.git
                          : `${GIT_LABEL.contains} ${workspace.repoCount}`),
                managedRow ? h(Badge, null, '已在管理中') : null),
              h('div', { className: 'wg-path' }, workspace.path)),
            !disabled && workspace.repoCount > 0
              ? h('span', { className: 'wg-chip' }, `${workspace.repoCount} 个仓库`)
              : null);
        })),
        hidden.length > 0
          ? h('div', { className: 'wg-hidden' },
            h('div', { className: 'wg-hidden-head' }, `已隐藏的仓库（${hidden.length}）`),
            hidden.map((path) => h('div', { key: path, className: 'wg-hidden-row' },
              h('span', { className: 'wg-path wg-grow', title: path }, path),
              h('button', { className: 'wg-btn', disabled: busy, onClick: () => onRestore(path) }, '恢复'))))
          : null,
      );
    }

    /** One vertical repository card in VS Code's source-control layout. */
    function RepoColumn({ workspaceId, workspaceTitle, repo, message, onMessageChange, onChanged, onPatch, onOptimistic, onHide, generating = false, sync = null, selected = false, onSelect }) {
      const [busy, setBusy] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [menu, setMenu] = React.useState(null);
      const [dialog, setDialog] = React.useState(null);
      const [drawer, setDrawer] = React.useState(null);
      const [collapsed, setCollapsed] = React.useState({ staged: false, changes: false, conflicts: false });

      const groups = repo.groups || { staged: [], changes: [], conflicts: [] };
      const sequencer = repo.sequencer || null;
      const repoBody = { workspaceId, repo: repo.path };
      /** Reentrancy guard: a second click must not start a parallel action. */
      const busyRef = React.useRef(false);

      const run = async (action, task, optimistic = null) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(action);
        setError(null);
        setNotice(null);
        const startedAt = perfNow();
        const before = repo;
        if (optimistic !== null) onOptimistic(optimistic);
        try {
          const result = await task();
          perfRecord(`action:${action}:response`, perfNow() - startedAt);
          if (result) setNotice(result);
          // Refresh only this card: a full `/state` was 136 ms of the 183 ms a
          // stage click used to cost. Falling back to it keeps a broken patch
          // from leaving a stale card on screen.
          const refreshStartedAt = perfNow();
          if (!NO_STATE_CHANGE.has(action)) {
            const patched = await onPatch(repo.path).catch(() => false);
            if (!patched) await onChanged();
          }
          perfRecord(`action:${action}:refresh`, perfNow() - refreshStartedAt);
        } catch (caught) {
          // Roll the prediction back, then read the truth: a failed stage can be
          // refused for a reason the client cannot predict (scope-conflict,
          // locked index), and guessing twice would be worse than one read.
          if (optimistic !== null) {
            onOptimistic(before);
            const patched = await onPatch(repo.path).catch(() => false);
            if (!patched) await onChanged();
          }
          setError(caught.message || String(caught));
        } finally {
          perfRecord(`action:${action}:idle`, perfNow() - startedAt);
          busyRef.current = false;
          setBusy(null);
        }
      };

      const post = (path, body) => call(path, postInit(body));
      const repoPost = (path, body) => post(path, { ...repoBody, ...body });

      const stageFile = (file) => run('stage', async () => {
        await repoPost('/stage', { paths: [file.path] });
        return `已暂存 ${file.path}`;
      }, applyStageChange(repo, { paths: [file.path] }));
      const unstageFile = (file) => run('unstage', async () => {
        await repoPost('/unstage', { paths: [file.path] });
        return `已取消暂存 ${file.path}`;
      }, applyStageChange(repo, { paths: [file.path], unstage: true }));
      const stageAll = () => run('stage-all', async () => {
        await repoPost('/stage', {});
        return '已暂存全部更改';
      }, applyStageChange(repo, { all: true }));
      const unstageAll = () => run('unstage-all', async () => {
        await repoPost('/unstage', {});
        return '已取消全部暂存';
      }, applyStageChange(repo, { all: true, unstage: true }));

      /** Conflict resolution: pick one side and stage it, or mark an edited file resolved. */
      const resolveFile = (file, strategy) => run('resolve', async () => {
        await repoPost('/resolve', { path: file.path, strategy });
        if (strategy === 'stage') return `已标记为已解决 ${file.path}`;
        return `已用 ${strategy === 'theirs' ? 'Theirs' : 'Ours'} 解决 ${file.path}`;
      });

      /** Down arrow: fetch + fast-forward only (never merges by hand). */
      const pullRepo = () => run('pull', async () => {
        const result = await repoPost('/sync', {});
        if (result.action === 'skipped') return `已跳过：${result.error || '工作区有未提交更改'}`;
        if (result.action === 'no-upstream') return '当前分支没有 upstream，只做了 fetch';
        if (result.action === 'up-to-date') return '已是最新';
        return `已拉取 ${result.branch || repo.branch || ''}`.trim();
      });

      /** Up arrow: push the current branch (sets upstream on first push). */
      const pushRepo = () => run('push', async () => {
        const result = await repoPost('/push', {});
        if (result.action === 'up-to-date') return '已是最新，无需推送';
        return `已推送 ${result.branch || repo.branch || ''}`.trim();
      });

      const confirmDiscard = (file) => setDialog({
        title: '删除更改',
        danger: true,
        confirmLabel: '删除',
        body: h('div', null,
          h('div', null, `将丢弃 ${file.path} 的未提交更改${file.untracked ? '（未跟踪文件会被删除，不可恢复）' : ''}。`),
          h('div', { className: 'wg-path', style: { marginTop: 6 } }, file.path)),
        onConfirm: () => run('discard', async () => {
          const result = await repoPost('/discard', { paths: [file.path] });
          if (result && result.ok === false) throw new Error('部分文件删除失败');
          return `已删除更改 ${file.path}`;
        }),
      });

      const ignoreFile = (file, mode) => run('ignore', async () => {
        const result = await repoPost('/ignore', { path: file.path, mode });
        return result.added ? `已写入 .gitignore：${result.pattern}` : `规则已存在：${result.pattern}`;
      });

      const openFile = (file, mode) => run('open', async () => {
        await repoPost('/open', { path: file.path, mode });
        return mode === 'reveal' ? '已在资源管理器中显示' : '已打开文件';
      });

      const openTerminal = () => run('terminal', async () => {
        const result = await repoPost('/terminal', {});
        return `已打开终端${result.command ? `（${result.command}）` : ''}`;
      });

      const copyPath = (file, relativePath) => run('copy', async () => {
        const absolute = `${repo.path}/${file.path}`.replace(/\/+/g, '/');
        const text = relativePath ? file.path : absolute;
        if (!(await copyText(text))) throw new Error('复制失败：剪贴板不可用');
        return relativePath ? '已复制相对路径' : '已复制绝对路径';
      });

      const showDiff = (file, staged) => {
        if (perfEnabled) perfPoint('diff:requested');
        const requestedAt = perfNow();
        setDrawer({ kind: 'diff', title: `${staged ? '已暂存 · ' : ''}${file.path}`, loading: true, text: '', error: null });
        repoPost('/diff', { path: file.path, staged: staged === true })
          .then((result) => {
            perfRecord('diff:fetch', perfNow() - requestedAt);
            setDrawer({ kind: 'diff', title: result.path, loading: false, text: result.text, error: null });
          })
          .catch((caught) => setDrawer({ kind: 'diff', title: file.path, loading: false, text: '', error: caught.message }));
      };

      const showHistory = (file) => {
        setDrawer({ kind: 'history', title: `文件历史 · ${file.path}`, loading: true, commits: [], error: null });
        repoPost('/history', { path: file.path })
          .then((result) => setDrawer({ kind: 'history', title: `文件历史 · ${result.path}`, loading: false, commits: result.commits, error: null }))
          .catch((caught) => setDrawer({ kind: 'history', title: `文件历史 · ${file.path}`, loading: false, commits: [], error: caught.message }));
      };

      const stashFile = (file) => run('stash', async () => {
        await repoPost('/stash', { paths: [file.path] });
        return '已贮藏更改（git stash pop 可恢复）';
      });
      const stashAll = () => run('stash-all', async () => {
        await repoPost('/stash', {});
        return '已贮藏全部更改（git stash pop 可恢复）';
      });

      const confirmAbortSequencer = () => setDialog({
        title: `中止${SEQ_NAME[sequencer] || ''}`,
        danger: true,
        confirmLabel: '中止',
        body: h('div', null,
          h('div', null, `中止会丢弃本仓库中${SEQ_NAME[sequencer] || ''}过程里已做但未提交的解决工作，且不可恢复。`),
          h('div', { className: 'wg-path', style: { marginTop: 6 } }, repo.path)),
        onConfirm: () => run('sequencer', async () => {
          await repoPost('/sequencer', { action: 'abort' });
          return `已中止${SEQ_NAME[sequencer] || ''}`;
        }),
      });

      const continueSequencer = () => run('sequencer', async () => {
        await repoPost('/sequencer', { action: 'continue' });
        return `已继续${SEQ_NAME[sequencer] || ''}`;
      });

      const commit = (pushAfter) => run(pushAfter ? 'commit-push' : 'commit', async () => {
        if (message.trim() === '') throw new Error('先写入或生成一条 commit message');
        const body = { message };
        if (sequencer === 'merge' && (groups.conflicts?.length ?? 0) === 0) body.allowSequencer = true;
        const result = await repoPost('/commit', body);
        if (result.action !== 'committed') throw new Error('没有可提交的更改');
        onMessageChange('');
        if (!pushAfter) return `已提交 ${result.commit || ''}`.trim();
        try {
          await repoPost('/push', {});
          return `已提交并推送 ${result.commit || ''}`.trim();
        } catch (pushError) {
          throw new Error(`已提交 ${result.commit || ''}，推送失败：${pushError.message}`);
        }
      });

      const draft = () => run('suggest', async () => {
        if ((groups.staged || []).length === 0) await repoPost('/stage', {});
        const result = await repoPost('/suggest', {});
        onMessageChange(result.message);
        return `草稿来自 ${result.model}${result.truncated ? '（diff 已截断）' : ''}`;
      });

      const loadBranches = async (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        try {
          const result = await repoPost('/branches', {});
          setMenu({
            x: rect.left,
            y: rect.bottom + 4,
            items: result.branches.map((branch) => ({
              label: `${branch.current ? '✓ ' : ''}${branch.name}${branch.upstream ? `  → ${branch.upstream}` : ''}`,
              onClick: () => run('branch', async () => {
                await repoPost('/branch-switch', { branch: branch.name });
                return `已切换到 ${branch.name}`;
              }),
            })),
          });
        } catch (caught) {
          setError(caught.message || String(caught));
        }
      };

      const openFileMenu = (event, file, section) => {
        event.preventDefault();
        event.stopPropagation();
        const close = () => setMenu(null);
        const items = [];
        if (section === 'conflicts') {
          items.push(
            {
              label: '用 Ours 解决',
              title: '取本侧版本并暂存；rebase 中 ours/theirs 含义相反（ours 是上游分支，theirs 是你的提交）',
              onClick: () => resolveFile(file, 'ours'),
            },
            {
              label: '用 Theirs 解决',
              title: '取对侧版本并暂存；rebase 中 ours/theirs 含义相反（ours 是上游分支，theirs 是你的提交）',
              onClick: () => resolveFile(file, 'theirs'),
            },
            { label: '标记为已解决', onClick: () => resolveFile(file, 'stage') },
            { sep: true },
          );
        }
        items.push(
          { label: '打开文件', onClick: () => openFile(file, 'file') },
          { label: '在资源管理器中显示', onClick: () => openFile(file, 'reveal') },
          { sep: true },
          { label: '复制路径', onClick: () => copyPath(file, false) },
          { label: '复制相对路径', onClick: () => copyPath(file, true) },
          { sep: true },
        );
        if (section === 'changes') {
          items.push({ label: '暂存', onClick: () => stageFile(file) });
          if (file.untracked) {
            items.push({
              label: '添加到 .gitignore ▸',
              onClick: () => setMenu({
                x: event.clientX,
                y: event.clientY,
                items: [
                  { label: '此文件', onClick: () => ignoreFile(file, 'file') },
                  { label: '此扩展名', onClick: () => ignoreFile(file, 'ext') },
                  { label: '此目录', onClick: () => ignoreFile(file, 'dir') },
                ],
              }),
            });
          }
          items.push({ label: '删除更改…', danger: true, onClick: () => confirmDiscard(file) });
        } else if (section === 'staged') {
          items.push({ label: '取消暂存', onClick: () => unstageFile(file) });
        }
        items.push({ sep: true }, { label: '查看 diff', onClick: () => showDiff(file, section === 'staged') });
        if (section !== 'conflicts') items.push({ label: '文件历史', onClick: () => showHistory(file) });
        if (section === 'changes') items.push({ sep: true }, { label: '贮藏更改', onClick: () => stashFile(file) });
        setMenu({ x: event.clientX, y: event.clientY, items });
      };

      const confirmHideCard = () => setDialog({
        title: '从面板移除',
        body: h('div', null,
          h('div', null, '只把这个仓库卡片从面板隐藏，不会删除文件、不会改动 git 历史；之后可在「管理工作区」里恢复。'),
          h('div', { className: 'wg-path', style: { marginTop: 6 } }, repo.path)),
        confirmLabel: '从面板移除',
        onConfirm: () => run('hide-card', async () => {
          await onHide(workspaceId, repo.path);
          return '已从面板移除（可在管理工作区恢复）';
        }),
      });

      const cardMenuItems = [
        { label: '全部暂存', onClick: () => stageAll() },
        { label: '全部取消暂存', onClick: () => unstageAll() },
        { label: '贮藏全部更改', onClick: () => stashAll() },
        { sep: true },
        { label: '获取远端更新', onClick: () => run('fetch', async () => {
          await repoPost('/fetch', {});
          return '已获取远端更新';
        }) },
        { label: '刷新', onClick: () => run('refresh', async () => { await onChanged(); return '已刷新'; }) },
        { label: '复制仓库路径', onClick: () => run('copy', async () => {
          if (!(await copyText(repo.path))) throw new Error('复制失败');
          return '已复制仓库路径';
        }) },
        { label: '在资源管理器中显示仓库', onClick: () => run('open', async () => {
          await repoPost('/open', { path: '.', mode: 'reveal' });
          return '已在资源管理器中显示';
        }) },
        { label: '在此仓库打开终端', onClick: () => openTerminal() },
        { sep: true },
        { label: '从面板移除…', danger: true, title: '只隐藏这张卡片，不删除文件', onClick: confirmHideCard },
      ];

      const openCardMenu = (event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({ x: event.clientX, y: event.clientY, items: cardMenuItems });
      };

      /** The same menu from a visible button: right-click alone hid it. */
      const openCardMenuFromButton = (event) => {
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu({ x: Math.max(8, rect.right - 200), y: rect.bottom + 4, items: cardMenuItems });
      };

      const sections = [
        { key: 'staged', title: '暂存的更改', files: groups.staged || [], empty: '没有暂存的更改' },
        { key: 'changes', title: '更改', files: groups.changes || [], empty: '没有未提交的更改' },
        { key: 'conflicts', title: '合并冲突', files: groups.conflicts || [], empty: '' },
      ].filter((section) => section.files.length > 0 || section.key !== 'conflicts');

      const totalFiles = (groups.staged?.length ?? 0) + (groups.changes?.length ?? 0) + (groups.conflicts?.length ?? 0);
      const conflictCount = groups.conflicts?.length ?? 0;
      const mergeReady = sequencer === 'merge' && conflictCount === 0;
      const behindCount = repo.behind ?? 0;
      const aheadCount = repo.ahead ?? 0;
      const dirty = totalFiles > 0;
      const state = conflictCount > 0 || sequencer !== null
        ? 'conflict'
        : dirty ? 'dirty' : behindCount > 0 ? 'behind' : aheadCount > 0 ? 'ahead' : 'clean';
      const stateTitle = conflictCount > 0
        ? `${conflictCount} 个冲突待解决`
        : sequencer
          ? `${SEQ_NAME[sequencer] || sequencer}进行中`
          : dirty
            ? `${totalFiles} 个文件有未提交更改`
            : behindCount > 0
              ? `远端有 ${behindCount} 个新提交待拉取`
              : aheadCount > 0
                ? `${aheadCount} 个本地提交待推送`
                : '工作区干净';
      const statusText = error || notice || '';
      const statusClass = error ? 'wg-status wg-status-error' : 'wg-status wg-status-ok';
      const recency = recencyOf(repo.lastCommit);
      /**
       * A disabled split button with no explanation reads as broken. The tooltip
       * names the one thing that would enable it, and the caret shares the state
       * so the pair never looks half-enabled.
       */
      const commitBlocked = busy !== null || generating || message.trim() === '';
      const commitBlockedReason = generating
        ? '正在生成提交信息，完成后即可提交'
        : busy !== null
          ? '当前操作进行中，稍后再试'
          : '先在提交框输入提交信息';

      return h('article', {
        className: 'wg-card',
        'data-repo': repo.path,
        'data-state': state,
        'data-dirty': dirty ? '1' : '0',
        'data-behind': behindCount > 0 ? '1' : '0',
        'data-sync': sync ? sync.state : undefined,
        'data-selected': selected ? '1' : undefined,
      },
        h('div', {
          className: 'wg-col-head',
          onContextMenu: openCardMenu,
          // The card header doubles as the detail-pane selector. Interactive
          // children keep their own behaviour, so buttons never toggle it.
          onClick: (event) => {
            if (!(event.target instanceof Element)) return;
            if (event.target.closest('button, a, input, textarea, select, label, [role="button"]')) return;
            onSelect?.(repo.path);
          },
        },
          h('div', { className: 'wg-col-line1' },
            h('span', { className: 'wg-state-dot', title: stateTitle, 'aria-hidden': 'true' }),
            h('span', { className: 'wg-repo-name', title: repo.repo }, repo.repo),
            h('span', { className: 'wg-grow' }),
            (repo.behind ?? 0) > 0
              ? h('span', { className: 'wg-behind', title: `远端有 ${repo.behind} 个新提交尚未拉取` }, `↓${repo.behind} 可更新`)
              : null,
            h('button', {
              type: 'button',
              className: `wg-icon-btn wg-repo-action${behindCount > 0 ? ' wg-icon-btn-accent' : ''}`,
              title: `拉取 ${repo.branch || ''}（fetch + 快进，不产生合并）`.trim(),
              'aria-label': `拉取 ${repo.repo}`,
              disabled: busy !== null,
              onClick: pullRepo,
            }, '↓'),
            h('button', {
              type: 'button',
              className: `wg-icon-btn wg-repo-action${aheadCount > 0 ? ' wg-icon-btn-ok' : ''}`,
              title: `推送 ${repo.branch || ''}`.trim(),
              'aria-label': `推送 ${repo.repo}`,
              disabled: busy !== null,
              onClick: pushRepo,
            }, '↑'),
            h('button', {
              type: 'button',
              className: 'wg-branch-btn',
              title: '切换分支',
              onClick: loadBranches,
              disabled: busy !== null,
            }, repo.branch || '(detached)'),
            sequencer
              ? h('span', { className: 'wg-seq' },
                h('span', { className: 'wg-seq-badge', title: stateTitle }, SEQ_BADGE[sequencer] || sequencer),
                h('button', {
                  type: 'button',
                  className: 'wg-icon-btn wg-seq-btn wg-seq-abort',
                  title: `${SEQ_NAME[sequencer] || ''}中止：丢弃本仓库里未完成的解决工作`,
                  'aria-label': `中止${SEQ_NAME[sequencer] || ''}`,
                  disabled: busy !== null,
                  onClick: confirmAbortSequencer,
                }, '中止…'),
                SEQ_CONTINUE.has(sequencer)
                  ? h('button', {
                    type: 'button',
                    className: 'wg-icon-btn wg-seq-btn wg-seq-continue',
                    title: conflictCount > 0 ? '先解决全部冲突再继续' : `继续${SEQ_NAME[sequencer] || ''}`,
                    'aria-label': `继续${SEQ_NAME[sequencer] || ''}`,
                    disabled: busy !== null || conflictCount > 0,
                    onClick: continueSequencer,
                  }, '继续')
                  : null)
              : null,
            h('button', {
              type: 'button',
              className: 'wg-icon-btn wg-terminal-btn',
              title: '在此仓库打开终端',
              'aria-label': `在 ${repo.repo} 打开终端`,
              disabled: busy !== null,
              onClick: openTerminal,
            }, terminalIcon),
            h('button', {
              type: 'button',
              className: 'wg-icon-btn',
              title: '更多操作',
              'aria-label': `${repo.repo} 的卡片菜单`,
              'aria-haspopup': 'menu',
              disabled: busy !== null,
              onClick: openCardMenuFromButton,
            }, '⋯')),
          h(RemoteLine, { remote: repo.remote }),
          h('div', { className: 'wg-col-line' },
            recency
              ? h('span', {
                className: 'wg-recency',
                'data-b': String(recency.bucket),
                title: recency.title,
              },
              h('span', { className: 'wg-recency-meter', 'aria-hidden': 'true' },
                [0, 1, 2, 3, 4].map((step) => h('span', {
                  key: step,
                  className: `wg-recency-seg${step < recency.lit ? ' wg-recency-on' : ''}`,
                }))),
              h('span', { className: 'wg-recency-text' }, recency.label))
              : null,
            workspaceTitle && workspaceTitle !== repo.repo
              ? h('span', { className: 'wg-ws-tag', title: workspaceTitle }, workspaceTitle)
              : null,
            h('span', { className: 'wg-grow' }),
            h('span', {
              className: `wg-chip wg-chip-ahead${aheadCount > 0 ? ' wg-chip-on' : ''}`,
              title: aheadCount > 0 ? `${aheadCount} 个本地提交待推送` : '没有待推送的提交',
            }, `↑${aheadCount}`),
            h('span', {
              className: `wg-chip wg-chip-behind${behindCount > 0 ? ' wg-chip-on' : ''}`,
              title: behindCount > 0 ? `远端有 ${behindCount} 个新提交待拉取` : '远端没有新提交',
            }, `↓${behindCount}`),
            h('span', {
              className: `wg-chip wg-chip-files${dirty ? ' wg-chip-on' : ''}`,
              title: dirty ? `${totalFiles} 个文件有未提交更改` : '工作区干净',
            }, `${totalFiles} 个文件`)),
          repo.lastCommit
            ? h('div', { className: 'wg-col-line' },
              h('span', { className: 'wg-commit', title: repo.lastCommit.subject }, `${repo.lastCommit.hash} ${repo.lastCommit.subject}`))
            : h('div', { className: 'wg-col-line' },
              h('span', { className: 'wg-commit' }, '—'))),

        sync ? h(SyncSteps, { sync }) : null,

        h('div', { className: 'wg-commit-box', 'aria-busy': generating ? 'true' : undefined },
          generating && message.trim() === ''
            ? h('div', {
              className: 'wg-msg-skeleton',
              'aria-label': `${repo.repo} 正在生成提交信息`,
              title: '正在为这个仓库生成 commit message',
            }, h('span', null, '正在生成提交信息…'))
            : h('textarea', {
              className: `wg-msg${generating ? ' wg-msg-live' : ''}`,
              value: message,
              placeholder: '提交信息（Ctrl+Enter 提交）',
              'aria-label': `${repo.repo} 的 commit message${busy !== null || generating ? `（${commitBlockedReason}）` : ''}`,
              onChange: (event) => onMessageChange(event.target.value),
              onKeyDown: (event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault();
                  if (busy === null && !generating) commit(false);
                }
              },
            }),
          h('button', {
            type: 'button',
            className: 'wg-sparkle',
            title: busy === 'suggest' ? '正在生成提交信息…' : 'AI 生成提交信息',
            'aria-label': 'AI 生成提交信息',
            'aria-busy': busy === 'suggest' ? 'true' : undefined,
            disabled: busy !== null || generating,
            onClick: draft,
          }, busy === 'suggest'
            ? h('span', { className: 'wg-spinner wg-spinner-violet wg-spinner-xs', 'aria-hidden': 'true' })
            : '✦'),
          h('div', { className: 'wg-commit-row' },
            h('button', {
              type: 'button',
              className: 'wg-btn wg-btn-primary wg-commit-main',
              title: commitBlocked ? commitBlockedReason : '提交：先把全部未暂存更改加入暂存区，再提交',
              disabled: commitBlocked,
              onClick: () => commit(false),
            }, busy === 'commit' ? '提交中…' : mergeReady ? '✓ 完成合并并提交' : '✓ 提交'),
            h('button', {
              type: 'button',
              className: 'wg-commit-caret',
              title: commitBlocked ? commitBlockedReason : '更多提交方式',
              'aria-label': commitBlocked ? `更多提交方式（${commitBlockedReason}）` : '更多提交方式',
              disabled: commitBlocked,
              onClick: (event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({
                  x: rect.right - 180,
                  y: rect.bottom + 4,
                  items: [
                    { label: '提交', onClick: () => commit(false) },
                    { label: '提交并推送', onClick: () => commit(true) },
                    { sep: true },
                    { label: '贮藏全部更改', onClick: () => stashAll() },
                  ],
                });
              },
            }, '▾'))),

        totalFiles === 0
          ? h('div', { className: 'wg-files-empty' }, '没有未提交的更改')
          : h('div', { className: 'wg-files', 'aria-label': '变更文件' }, sections.map((section) => h('div', { key: section.key },
            h('div', {
              className: 'wg-sec-head',
              role: 'button',
              tabIndex: 0,
              'aria-expanded': !collapsed[section.key],
              onClick: () => setCollapsed((previous) => ({ ...previous, [section.key]: !previous[section.key] })),
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setCollapsed((previous) => ({ ...previous, [section.key]: !previous[section.key] }));
                }
              },
            },
            h('span', { className: 'wg-sec-caret' }, collapsed[section.key] ? '▸' : '▾'),
            h('span', null, section.title),
            h('span', { className: `wg-sec-count wg-sec-count-${section.key}` }, String(section.files.length)),
            h('span', { className: 'wg-sec-actions' },
              section.key === 'staged'
                ? h('button', {
                  className: 'wg-icon-btn', title: '全部取消暂存', 'aria-label': '全部取消暂存',
                  onClick: (event) => { event.stopPropagation(); unstageAll(); },
                }, '−')
                : null,
              section.key === 'changes'
                ? h('button', {
                  className: 'wg-icon-btn', title: '全部暂存', 'aria-label': '全部暂存',
                  onClick: (event) => { event.stopPropagation(); stageAll(); },
                }, '＋')
                : null)),
            collapsed[section.key] ? null : section.files.map((file) => {
              const parts = splitPath(file.path);
              const added = typeof file.added === 'number' && file.added > 0 ? `+${file.added}` : '';
              const removed = typeof file.removed === 'number' && file.removed > 0 ? `−${file.removed}` : '';
              const counts = [added, removed].filter(Boolean);
              return h('div', {
                key: `${section.key}:${file.path}`,
                className: 'wg-file',
                tabIndex: 0,
                title: file.path,
                onClick: () => showDiff(file, section.key === 'staged'),
                onContextMenu: (event) => openFileMenu(event, file, section.key),
              },
              h('span', { className: `wg-file-status wg-file-status-${statusTone(file)}` }, displayStatus(file)),
              h('span', { className: 'wg-file-name', title: parts.name }, parts.name),
              h('span', { className: 'wg-file-dir', title: parts.dir }, parts.dir),
              h('span', { className: 'wg-file-stat' }, counts.map((text, index) => h('span', {
                key: text,
                className: text.startsWith('+') ? 'wg-file-stat-add' : 'wg-file-stat-del',
              }, index === 0 ? text : ` ${text}`))),
              h('span', { className: 'wg-file-actions' },
                section.key === 'staged'
                  ? h('button', {
                    className: 'wg-icon-btn', title: '取消暂存', 'aria-label': `取消暂存 ${file.path}`,
                    onClick: (event) => { event.stopPropagation(); unstageFile(file); },
                  }, '−')
                  : h('button', {
                    className: 'wg-icon-btn', title: '暂存', 'aria-label': `暂存 ${file.path}`,
                    onClick: (event) => { event.stopPropagation(); stageFile(file); },
                  }, '＋'),
                section.key === 'changes'
                  ? h('button', {
                    className: 'wg-icon-btn', title: '删除更改', 'aria-label': `删除更改 ${file.path}`,
                    onClick: (event) => { event.stopPropagation(); confirmDiscard(file); },
                  }, '↩')
                  : null));
            })))),
        h('div', { className: statusClass, role: error ? 'alert' : undefined, title: statusText }, statusText),
        menu ? h(Menu, { menu, onClose: () => setMenu(null) }) : null,
        dialog ? h(ConfirmDialog, { dialog, onClose: () => setDialog(null) }) : null,
        drawer ? h(Drawer, { drawer, onClose: () => setDrawer(null) }) : null);
    }

    /**
     * Aggregate progress for the running (or last finished) one-click sync:
     * one bar plus `done/total · stage · elapsed`. Elapsed comes from the polled
     * snapshot, so no separate timer is needed.
     */
    function SyncProgress({ job }) {
      const running = job.status === 'running';
      const total = job.total || 0;
      const done = job.doneCount || 0;
      const pct = total === 0 ? 0 : Math.round((done / total) * 100);
      const seconds = ((job.elapsedMs || 0) / 1000).toFixed(1);
      // Fetch and drafting run at the same time, so name every stage that is
      // currently active instead of pretending there is a single "current" one.
      const activeStages = new Set((job.rows || [])
        .filter((row) => row.state === 'active' && row.stage)
        .map((row) => row.stage));
      const activeLabel = SYNC_STAGES
        .filter(([stage]) => activeStages.has(stage))
        .map(([, label]) => label)
        .join('/');
      const text = running
        ? `${done}/${total} · ${activeLabel ? `${activeLabel}中` : '准备中'} · ${seconds}s`
        : `完成 ${done}/${total} · ${seconds}s`;
      return h('span', {
        className: 'wg-sync',
        'data-status': job.status,
        role: 'status',
        'aria-live': 'polite',
        title: running
          ? `完全同步进行中：${done} 个仓库已结束，共 ${total} 个`
          : `完全同步完成：${job.okCount} 同步 / ${job.skippedCount} 跳过 / ${job.failedCount} 失败，用时 ${seconds} 秒${job.reusedFetch ? '（复用最近一次远端检查）' : ''}`,
      },
      h('span', { className: 'wg-sync-bar', 'aria-hidden': 'true' },
        h('span', { className: 'wg-sync-fill', style: { width: `${pct}%` } })),
      h('span', { className: 'wg-sync-label' }, text));
    }

    /** The five stage dots for one card, rendered only for repos in a job. */
    function SyncSteps({ sync }) {
      const elapsed = Object.values(sync.ms || {}).reduce((sum, value) => sum + value, 0);
      const settled = sync.state === 'done' || sync.state === 'skipped' || sync.state === 'failed';
      return h('div', {
        className: 'wg-sync-steps',
        'data-state': sync.state,
        title: sync.error || (sync.message ? sync.message.split('\n')[0] : ''),
      },
      SYNC_STAGES.map(([stage, label]) => h('span', {
        key: stage,
        className: 'wg-sync-step',
        'data-status': sync.steps?.[stage] ?? 'pending',
        title: `${label}${sync.ms?.[stage] !== undefined ? ` · ${sync.ms[stage]}ms` : ''}`,
      }, h('span', { className: 'wg-sync-dot', 'aria-hidden': 'true' }), label)),
      settled && elapsed > 0 ? h('span', { className: 'wg-sync-time' }, `${(elapsed / 1000).toFixed(1)}s`) : null);
    }

    /**
     * Four card silhouettes for the first `/state` read. The header and every
     * control are already live; only the card bodies are still unknown.
     */
    function SkeletonStrip() {
      const cards = [0, 1, 2, 3].map((index) => h('div', { key: index, className: 'wg-skel-card', 'aria-hidden': 'true' },
        h('div', { className: 'wg-skel-line short' }),
        h('div', { className: 'wg-skel-line' }),
        h('div', { className: 'wg-skel-line tall' }),
        h('div', { className: 'wg-skel-line grow' }),
        h('div', { className: 'wg-skel-line short' })));
      return h('div', { className: 'wg-panel' },
        h('div', { className: 'wg-sr-only', role: 'status' }, '正在读取仓库状态'),
        h('div', { className: 'wg-strip-wrap' }, h('div', { className: 'wg-skel' }, cards)));
    }

    /**
     * Detail pane under the card board. With no selection it summarizes the
     * workspace and lists the repositories that need attention (click one to
     * open it); with a selection it shows that repository's facts and change
     * list. Read-only on purpose: every write stays in the card, so this pane
     * can never start an action the user did not see.
     */
    function RepoDetail({ items, failures = [], selectedPath, onSelect, lastUpdated }) {
      const selected = selectedPath === null
        ? null
        : items.find((item) => item.repo.path === selectedPath) || null;

      const fact = (label, value) => h('div', { key: label, className: 'wg-fact' },
        h('span', { className: 'wg-detail-label' }, label), value);

      const chip = (tone, text) => h('span', { className: `wg-chip wg-chip-${tone} wg-chip-on` }, text);

      const repoFacts = (item) => {
        const repo = item.repo;
        const ahead = repo.ahead ?? 0;
        const behind = repo.behind ?? 0;
        return h('div', { className: 'wg-detail-facts' },
          fact('路径', h('div', { className: 'wg-detail-value wg-path', title: repo.path }, repo.path)),
          fact('工作区', h('div', { className: 'wg-detail-value', title: item.workspaceTitle }, item.workspaceTitle)),
          fact('分支', h('div', { className: 'wg-detail-value' }, repo.branch || '—')),
          fact('远端', h('div', { className: 'wg-detail-value', title: repo.remote?.url || '' }, repo.remote?.label || '—')),
          fact('最近提交', h('div', { className: 'wg-detail-value', title: repo.lastCommit?.subject || '' },
            repo.lastCommit ? `${repo.lastCommit.hash} ${repo.lastCommit.subject}` : '—')),
          fact('同步', h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { className: `wg-chip wg-chip-ahead${ahead > 0 ? ' wg-chip-on' : ''}` }, `↑${ahead}`),
            h('span', { className: `wg-chip wg-chip-behind${behind > 0 ? ' wg-chip-on' : ''}` }, `↓${behind}`),
            repo.sequencer
              ? h('span', { className: 'wg-chip wg-chip-warn' }, SEQ_BADGE[repo.sequencer] || repo.sequencer)
              : null)));
      };

      const changeList = (repo) => {
        const groups = repo.groups || { staged: [], changes: [], conflicts: [] };
        const total = (groups.staged?.length ?? 0) + (groups.changes?.length ?? 0) + (groups.conflicts?.length ?? 0);
        if (total === 0) return h('div', { className: 'wg-detail-empty' }, '工作区干净：这个仓库没有未提交的更改。');
        const sections = [
          ['staged', '暂存的更改', groups.staged || []],
          ['changes', '更改', groups.changes || []],
          ['conflicts', '合并冲突', groups.conflicts || []],
        ].filter(([, , files]) => files.length > 0);
        return h('div', { className: 'wg-detail-files' }, sections.map(([key, title, files]) => h('div', { key },
          h('div', { className: 'wg-detail-sec-head' },
            h('span', null, title),
            h('span', { className: `wg-sec-count wg-sec-count-${key}` }, String(files.length))),
          files.slice(0, 200).map((file) => {
            const parts = splitPath(file.path);
            const added = typeof file.added === 'number' && file.added > 0 ? `+${file.added}` : '';
            const removed = typeof file.removed === 'number' && file.removed > 0 ? `−${file.removed}` : '';
            return h('div', { key: `${key}:${file.path}`, className: 'wg-file', title: file.path },
              h('span', { className: `wg-file-status wg-file-status-${statusTone(file)}` }, displayStatus(file)),
              h('span', { className: 'wg-file-name', title: parts.name }, parts.name),
              h('span', { className: 'wg-file-dir', title: parts.dir }, parts.dir),
              h('span', { className: 'wg-file-stat' }, [added, removed].filter(Boolean).join(' ')));
          }))));
      };

      /** Repos with uncommitted work, conflicts or unpulled commits, worst first. */
      const attention = items
        .filter((item) => {
          const repo = item.repo;
          const total = (repo.groups?.staged?.length ?? 0) + (repo.groups?.changes?.length ?? 0) + (repo.groups?.conflicts?.length ?? 0);
          return total > 0 || (repo.behind ?? 0) > 0 || Boolean(repo.sequencer);
        })
        .sort((a, b) => (a.rank - b.rank) || a.repo.repo.localeCompare(b.repo.repo));

      const summaryBody = () => h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
        failures.length > 0
          ? fact('错误', h('div', { className: 'wg-detail-value', style: { color: 'var(--wg-danger)', whiteSpace: 'normal' } }, failures.join('；')))
          : null,
        h('div', { style: { minWidth: 0 } },
          h('div', { className: 'wg-detail-sec-head' }, '需要处理'),
          attention.length === 0
            ? h('div', { className: 'wg-detail-empty' }, '所有仓库都干净且与远端同步。')
            : attention.map((item) => {
              const repo = item.repo;
              const total = (repo.groups?.staged?.length ?? 0) + (repo.groups?.changes?.length ?? 0) + (repo.groups?.conflicts?.length ?? 0);
              return h('div', {
                key: repo.path,
                className: 'wg-detail-row',
                role: 'button',
                tabIndex: 0,
                title: repo.path,
                onClick: () => onSelect(repo.path),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(repo.path);
                  }
                },
              },
              h('span', { className: 'wg-state-dot', style: { background: total > 0 ? 'var(--wg-warn)' : 'var(--wg-accent)' }, 'aria-hidden': 'true' }),
              h('span', { style: { fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, repo.repo),
              h('span', { className: 'wg-grow' }),
              total > 0 ? chip('files', `${total} 个文件`) : null,
              (repo.behind ?? 0) > 0 ? chip('behind', `↓${repo.behind}`) : null);
            })));

      const detailBody = () => h('div', { className: 'wg-detail-body' },
        repoFacts(selected),
        changeList(selected.repo));

      return h('section', { className: 'wg-detail', 'aria-label': '仓库详情' },
        h('div', { className: 'wg-detail-head' },
          h('span', { className: 'wg-detail-title', title: selected ? selected.repo.path : undefined },
            selected ? selected.repo.repo : '工作区汇总'),
          selected && selected.workspaceTitle !== selected.repo.repo
            ? h('span', { className: 'wg-chip', title: selected.workspaceTitle }, selected.workspaceTitle)
            : null,
          selected
            ? null
            : h('div', { className: 'wg-detail-chips' },
              h('span', { className: 'wg-chip' }, `${items.length} 个仓库`),
              h('span', { className: 'wg-chip wg-chip-ahead wg-chip-on' }, `${items.filter((item) => repoNeedsAction(item.repo)).length} 个待处理`),
              lastUpdated ? h('span', { className: 'wg-chip' }, `最近更新 ${lastUpdated}`) : null),
          h('span', { className: 'wg-grow' }),
          selected
            ? h('button', { className: 'wg-btn', onClick: () => onSelect(null) }, '返回汇总')
            : h('span', { className: 'wg-muted', style: { fontSize: 11 } }, '点卡片标题查看仓库详情')),
        selected
          ? detailBody()
          : h('div', { className: 'wg-detail-body', 'data-single': '1' }, summaryBody()));
    }

    /** One horizontal strip of repository cards; cards never wrap. */
    function RepoGrid({ data, columns, onRefresh, onPatchRepo, onApplyRow, fresh = true, stripRef, messages, onMessageChange, generatingPaths, syncByPath, hiddenCount = 0, onHide, lastUpdated }) {
      const workspaces = data?.workspaces ?? [];
      const items = [];
      const failures = [];
      for (const workspace of workspaces) {
        if (workspace.error) failures.push(`${workspace.title || workspace.path}：${workspace.error}`);
        for (const repo of workspace.repos ?? []) {
          items.push({
            workspaceId: workspace.id || workspace.path,
            workspaceTitle: workspace.title || workspace.path,
            repo,
            /** 0 = has work, 1 = idle; the strip sorts on this. */
            rank: repoNeedsAction(repo) ? 0 : 1,
          });
        }
      }
      // Two dimensions: cards with work float to the left; inside either group
      // the newest last commit leads. Stable, so equal times keep the host's
      // workspace/repo order.
      items.sort(compareRepoCards);

      const [scroll, setScroll] = React.useState({ left: false, right: false });
      const effectiveColumns = Math.min(columns, Math.max(1, items.length));

      // First paint of the strip: the two numbers the entry path is judged on.
      // Recorded once per mount (`perfPoints` is cleared afterwards, so a later
      // poll that happens to change the card count does not re-record).
      React.useLayoutEffect(() => {
        // Cards painted from the module cache are not the measurement: wait for
        // the first paint of a fresh `/state` so the number stays comparable.
        if (!fresh) return;
        const mountedAt = perfPoints.get('mount');
        const stateAt = perfPoints.get('state');
        // An empty strip has no first card to time. Drop the points anyway: a
        // card appearing on the 10 s poll must not be reported as "15 s to first
        // paint" later on.
        if (items.length === 0) {
          perfPoints.delete('mount');
          perfPoints.delete('state');
          return;
        }
        if (mountedAt !== undefined) perfRecord('mount:firstCard', perfNow() - mountedAt, { cards: items.length });
        if (stateAt !== undefined) perfRecord('state:firstCard', perfNow() - stateAt, { cards: items.length });
        perfPoints.delete('mount');
        perfPoints.delete('state');
      }, [items.length, fresh]);

      const measure = React.useCallback(() => {
        const element = stripRef.current;
        if (!element) return;
        const max = element.scrollWidth - element.clientWidth;
        const left = element.scrollLeft > 2;
        const right = max > 2 && element.scrollLeft < max - 2;
        setScroll((previous) => (previous.left === left && previous.right === right ? previous : { left, right }));
      }, [stripRef]);

      React.useEffect(() => { measure(); }, [measure, items.length, columns]);

      React.useEffect(() => {
        const element = stripRef.current;
        if (!element) return undefined;
        const onWheel = (event) => {
          // Nested scroll areas (a long change list, the message box) own the
          // wheel: turning a vertical gesture into strip scroll would make them
          // unreachable with a trackpad. The strip itself also scrolls
          // vertically now, so a wheel must not hijack that either.
          const target = event.target;
          if (target instanceof Element && target.closest('.wg-files, .wg-msg')) return;
          if (element.scrollWidth <= element.clientWidth + 2) return;
          if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
          if (element.scrollHeight > element.clientHeight + 2) return;
          element.scrollLeft += event.deltaY;
          event.preventDefault();
        };
        element.addEventListener('wheel', onWheel, { passive: false });
        return () => element.removeEventListener('wheel', onWheel);
      }, [stripRef, items.length]);

      const scrollByCards = (direction) => {
        const element = stripRef.current;
        if (!element || element.scrollWidth <= element.clientWidth + 2) return;
        const perCard = element.clientWidth / Math.max(1, effectiveColumns) + GAP;
        element.scrollBy({ left: direction * perCard, behavior: 'smooth' });
      };

      /**
       * FLIP: a reorder moves cards, so they glide into the new slot instead of
       * teleporting. Positions come from `offsetLeft/offsetTop` (layout, not
       * paint) because the strip scrolls horizontally — `getBoundingClientRect`
       * would read a scroll as a move and animate cards that never changed slot.
       */
      const gridRef = React.useRef(null);
      const slotsRef = React.useRef(new Map());
      const flipRunRef = React.useRef(0);
      const orderKey = items.map((item) => item.repo.path).join('\n');
      React.useLayoutEffect(() => {
        const grid = gridRef.current;
        if (!grid) return;
        const cards = Array.from(grid.children).filter((card) => card.hasAttribute('data-repo'));
        const previous = slotsRef.current;
        const next = new Map();
        const moved = [];
        for (const card of cards) {
          const key = card.getAttribute('data-repo');
          const slot = { left: card.offsetLeft, top: card.offsetTop };
          next.set(key, slot);
          const before = previous.get(key);
          if (!before) continue;
          const dx = before.left - slot.left;
          const dy = before.top - slot.top;
          if (dx === 0 && dy === 0) continue;
          moved.push({ card, dx, dy });
        }
        slotsRef.current = next;
        // A card left transformed by a superseded run would stay offset (or keep
        // its inline `transition: none`) forever; reset it before doing anything
        // else. `offsetLeft` ignores transforms, so this never skews `moved`.
        const moving = new Set(moved.map((entry) => entry.card));
        for (const card of cards) {
          if (card.style.transform === '' || moving.has(card)) continue;
          card.style.transition = 'none';
          card.style.transform = '';
          card.style.transition = '';
        }
        const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced || moved.length === 0) return;
        for (const { card, dx, dy } of moved) {
          card.style.transition = 'none';
          card.style.transform = `translate(${dx}px, ${dy}px)`;
        }
        // Commit the inverted positions before releasing them, or the browser
        // coalesces both writes and the cards never animate.
        void grid.offsetWidth;
        const run = flipRunRef.current + 1;
        flipRunRef.current = run;
        requestAnimationFrame(() => {
          if (flipRunRef.current !== run) return;
          for (const { card } of moved) {
            card.style.transition = '';
            card.style.transform = '';
          }
        });
      }, [orderKey, items.length]);

      /** Card whose details the pane shows; null renders the workspace summary. */
      const [selectedPath, setSelectedPath] = React.useState(null);
      const selectRepo = React.useCallback((path) => {
        setSelectedPath((previous) => (path === null || previous === path ? null : path));
      }, []);
      // A repo that disappears from the board (hidden, removed, unfetched) must
      // not keep the pane on a card that no longer exists.
      React.useEffect(() => {
        if (selectedPath === null) return;
        if (!orderKey.split('\n').includes(selectedPath)) setSelectedPath(null);
      }, [orderKey, selectedPath]);

      if (items.length === 0) {
        return h('div', { className: 'wg-empty' },
          workspaces.length === 0
            ? '还没有托管的工作区。点右上角「管理工作区」开始。'
            : hiddenCount > 0
              ? '所有仓库卡片都已隐藏。打开「管理工作区」可以恢复。'
              : '托管的工作区下没有发现 Git 仓库。');
      }

      return h('div', { className: 'wg-panel' },
        failures.length > 0 ? h('div', { className: 'wg-error' }, failures.join('；')) : null,
        h('div', { className: 'wg-strip-wrap' },
          scroll.left
            ? h('button', {
              type: 'button', className: 'wg-scroll wg-scroll-left', 'aria-label': '向左滚动',
              onClick: () => scrollByCards(-1),
            }, '‹')
            : null,
          h('div', {
            ref: stripRef,
            className: 'wg-strip',
            onScroll: measure,
            tabIndex: 0,
            role: 'region',
            'aria-label': '仓库卡片',
          },
          h('div', {
            ref: gridRef,
            className: 'wg-grid',
            style: { '--wg-cols': String(effectiveColumns) },
          }, items.map((item) => h(RepoColumn, {
            key: item.repo.path,
            workspaceId: item.workspaceId,
            workspaceTitle: item.workspaceTitle,
            repo: item.repo,
            message: messages?.[item.repo.path] ?? '',
            onMessageChange: (value) => onMessageChange(item.repo.path, value),
            onChanged: onRefresh,
            onPatch: (repoPath) => onPatchRepo(item.workspaceId, repoPath),
            onOptimistic: (row) => onApplyRow(item.workspaceId, item.repo.path, row),
            onHide,
            generating: generatingPaths?.has(item.repo.path) ?? false,
            sync: syncByPath?.get(item.repo.path) ?? null,
            selected: selectedPath === item.repo.path,
            onSelect: selectRepo,
          })))),
          scroll.right
            ? h('button', {
              type: 'button', className: 'wg-scroll wg-scroll-right', 'aria-label': '向右滚动',
              onClick: () => scrollByCards(1),
            }, '›')
            : null),
        h(RepoDetail, {
          items,
          failures,
          selectedPath,
          onSelect: selectRepo,
          lastUpdated,
        }));
    }

    function Page() {
      // The mount point is stamped once per mount, not per `loadIndex` call:
      // 管理工作区 save and the retry button both re-enter the loader, and they
      // must not reset the "how long until the first card" measurement.
      const mountedRef = React.useRef(false);
      if (!mountedRef.current) {
        mountedRef.current = true;
        perfPoint('mount');
        perfMark('mount');
      }
      /**
       * Toolbar density. Chosen from the **window** width, not the pane width, so
       * collapsing the sidebar changes the available space but never the toolbar:
       * the far edge would otherwise wrap to a second row, which pushed the whole
       * workbench down by one row height and made the panel visibly jump.
       *   full    — every control inline (wide windows)
       *   compact — 最近更新 / 性能 / 管理工作区 fold into ⋯ (default desktop size)
       *   narrow  — the two counter chips fold into ⋯ as well
       */
      const toolbarLayout = (width) => (width >= 1240 ? 'full' : width >= 960 ? 'compact' : 'narrow');
      const [layout, setLayout] = React.useState(() => (
        typeof window === 'undefined' ? 'full' : toolbarLayout(window.innerWidth)
      ));
      const headRef = React.useRef(null);
      React.useEffect(() => {
        const measure = () => setLayout(toolbarLayout(window.innerWidth));
        measure();
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
      }, []);
      /**
       * The width thresholds are a starting guess — the sidebar is resizable, so
       * the real test is whether the rendered bar wrapped (one row is 53 px). If
       * it did, step the density down until it fits; never wrap, so the height
       * stays constant and the workbench below never jumps.
       */
      React.useEffect(() => {
        if (layout === 'narrow') return undefined;
        const element = headRef.current;
        if (!element) return undefined;
        const check = () => {
          if (element.offsetHeight > 60) setLayout(layout === 'full' ? 'compact' : 'narrow');
        };
        check();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(check);
        observer.observe(element);
        return () => observer.disconnect();
      }, [layout]);
      /** The ⋯ menu folds the controls the current density hides. */
      const [moreMenu, setMoreMenu] = React.useState(null);
      // Read once: with a cached snapshot the cards are on screen at the first
      // frame and the fresh `/state` only replaces them.
      const cached = lastSnapshot;
      const [phase, setPhase] = React.useState(() => (cached !== null ? 'panel' : 'loading'));
      const [workspaces, setWorkspaces] = React.useState([]);
      const [workspacesLoading, setWorkspacesLoading] = React.useState(false);
      const [managed, setManaged] = React.useState([]);
      const [hidden, setHidden] = React.useState([]);
      const [data, setData] = React.useState(() => (cached !== null ? cached.data : null));
      /** False while the cards on screen come from the module cache. */
      const [dataFresh, setDataFresh] = React.useState(() => cached === null);
      /** True while the host is revalidating a cached read behind the cards. */
      const [stateRefreshing, setStateRefreshing] = React.useState(false);
      /** The `generatedAt` of the state on screen; the poll sends it as `since`. */
      const generatedAtRef = React.useRef(cached !== null ? (cached.generatedAt ?? null) : null);
      /** Mirror of `data` for event handlers: the row patch has to read the
       *  current tree synchronously, before React commits the next render. */
      const dataRef = React.useRef(null);
      dataRef.current = data;
      /** Bumped by every local row write; a poll that started earlier is dropped. */
      const stateGenRef = React.useRef(0);

      /** Every server read goes through here, so cache and freshness agree. */
      const applyState = React.useCallback((next) => {
        generatedAtRef.current = typeof next?.generatedAt === 'number' ? next.generatedAt : null;
        lastSnapshot = { data: next, at: Date.now(), generatedAt: generatedAtRef.current };
        setData(next);
        setDataFresh(true);
        setStateRefreshing(next?.refreshing === true);
      }, []);
      const [error, setError] = React.useState(null);
      const [saving, setSaving] = React.useState(false);
      const [loading, setLoading] = React.useState(false);
      const [fetching, setFetching] = React.useState(false);
      const [fetchError, setFetchError] = React.useState(null);
      const [batchBusy, setBatchBusy] = React.useState(null);
      const [batchNotice, setBatchNotice] = React.useState(null);
      /** Periodic full sync: the gear popover, and a save in flight. */
      const [scheduleOpen, setScheduleOpen] = React.useState(false);
      const [scheduleSaving, setScheduleSaving] = React.useState(false);
      /** Latest one-click sync snapshot (kept after it finishes, as a record). */
      const [syncJob, setSyncJob] = React.useState(null);
      const syncCancelledRef = React.useRef(false);
      const [messages, setMessages] = React.useState({});
      const [lastUpdated, setLastUpdated] = React.useState(() => (cached !== null ? clockStamp(new Date(cached.at)) : null));
      const fetchedRef = React.useRef(false);
      const fetchPromiseRef = React.useRef(null);
      const workspacesStaleRef = React.useRef(true);
      const refreshRef = React.useRef(false);
      const lastFocusRefreshRef = React.useRef(0);
      const batchBusyRef = React.useRef(null);
      const [preferredColumns, setPreferredColumns] = React.useState(readColumns);
      /** 性能 measurement: recording now, and the run being shown. */
      const [perfActive, setPerfActive] = React.useState(() => perfEnabled);
      const [perfRun, setPerfRun] = React.useState(null);
      const stripRef = React.useRef(null);
      const columns = useElementColumns(stripRef, phase, preferredColumns, data !== null);
      const changeColumns = (count) => {
        setPreferredColumns(count);
        storeColumns(count);
      };

      /**
       * Workspace list for the picker. This is the one call that probes every
       * workspace with git, so it only runs when the picker actually needs it.
       */
      const loadWorkspaces = React.useCallback(async (refresh) => {
        setWorkspacesLoading(true);
        try {
          const index = await call(`/workspaces${refresh ? '?refresh=1' : ''}`);
          setWorkspaces(index.workspaces || []);
          setManaged(index.managed || []);
          setHidden(index.hiddenRepos || []);
          workspacesStaleRef.current = false;
          return true;
        } catch (caught) {
          setError(caught.message || String(caught));
          return false;
        } finally {
          setWorkspacesLoading(false);
        }
      }, []);

      /**
       * Entry path: `/managed` is a cheap read with no workspace probing, so the
       * panel and its toolbar can render before the slow workspace scan.
       */
      const loadIndex = React.useCallback(async (refresh) => {
        setError(null);
        setLoading(true);
        try {
          const managedAt = perfNow();
          const index = await call('/managed');
          perfRecord('entry:managed', perfNow() - managedAt);
          perfPoint('managed');
          setManaged(index.workspaces || []);
          setHidden(index.hiddenRepos || []);
          if ((index.workspaces || []).length === 0) {
            setPhase('picker');
            const listed = await loadWorkspaces(refresh === true || workspacesStaleRef.current);
            if (!listed) setPhase('error');
          } else {
            setPhase('panel');
            const stateAt = perfNow();
            const entryState = await call('/state');
            applyState(entryState);
            perfRecord('entry:state', perfNow() - stateAt);
            perfPoint('state');
            setLastUpdated(clockStamp(new Date()));
            // A stale paint (host disk snapshot or a cached read) is revalidated
            // after the cards are on screen; the entry read itself never waits
            // for git. `wait` is fine here because nothing is blocked on it.
            if (entryState !== null && entryState.stale === true) {
              setTimeout(() => { void refreshState({ quiet: true, reason: 'entry-stale', wait: true }); }, 0);
            }
          }
        } catch (caught) {
          setError(caught.message || String(caught));
          setPhase('error');
        } finally {
          setLoading(false);
        }
      }, [loadWorkspaces, applyState]);

      /** Show the picker, refreshing the workspace list only when it is stale. */
      const openPicker = () => {
        setPhase('picker');
        if (workspaces.length === 0 || workspacesStaleRef.current) {
          const hadList = workspaces.length > 0;
          void loadWorkspaces(workspacesStaleRef.current).then((listed) => {
            // Nothing to fall back on: show the error screen with its retry button.
            if (!listed && !hadList) setPhase('error');
          });
        }
      };

      /** One owner for every card's commit message, so batch commit sees edits. */
      const setCardMessage = React.useCallback((path, value) => {
        setMessages((previous) => (previous[path] === value ? previous : { ...previous, [path]: value }));
      }, []);

      /**
       * Reload `/state`. `quiet` is for background polls: a failure keeps the
       * banner untouched instead of starting to shout. One refresh at a time.
       *
       * Two host-side cache contracts are honoured here:
       *   - `wait: true` is for a caller that is about to look at the result
       *     (刷新 / after a fetch / after a batch): it waits for a fresh read.
       *   - everything else sends `since=<generatedAt>`; when the host's cached
       *     read has not changed it answers `{ unchanged: true }` and the panel
       *     does not re-render at all.
       */
      const refreshState = React.useCallback(async (options) => {
        const quiet = options?.quiet === true;
        const reason = options?.reason ?? 'card';
        const wait = options?.wait === true;
        if (refreshRef.current) {
          perfRecord('state:skip', 0, { quiet, reason });
          return false;
        }
        refreshRef.current = true;
        const startedAt = perfNow();
        const startedGen = stateGenRef.current;
        try {
          const query = wait
            ? '?wait=1'
            : (generatedAtRef.current !== null ? `?since=${generatedAtRef.current}` : '');
          const next = await call(`/state${query}`);
          if (next !== null && typeof next === 'object' && next.unchanged === true) {
            setStateRefreshing(false);
            perfRecord('state:unchanged', perfNow() - startedAt, { quiet, reason });
            return true;
          }
          if (stateGenRef.current !== startedGen) {
            // A card was patched (click) while this read was in flight; applying
            // it would flash the pre-click row back. The next poll heals it.
            perfRecord('state:dropped', perfNow() - startedAt, { quiet, reason });
            return false;
          }
          applyState(next);
          perfRecord('state:reload', perfNow() - startedAt, { quiet, reason });
          setError(null);
          setLastUpdated(clockStamp(new Date()));
          return true;
        } catch (caught) {
          perfRecord('state:reload', perfNow() - startedAt, { quiet, reason, failed: true });
          if (!quiet) setError(caught.message || String(caught));
          return false;
        } finally {
          refreshRef.current = false;
        }
      }, [applyState]);

      /**
       * Refresh ONE card instead of the whole panel.
       *
       * `POST /api/repo-state` reads a single repository (~40 ms) where the old
       * `await onChanged()` re-read every workspace (~150 ms) after each click.
       * Returns false when the row cannot be placed, so the caller can fall back
       * to a full refresh rather than leave a stale card on screen.
       */
      const applyRow = React.useCallback((workspaceId, repoPath, row) => {
        const current = dataRef.current;
        if (current === null) return false;
        let placed = false;
        const workspaces = (current.workspaces ?? []).map((workspace) => {
          if (workspace.id !== workspaceId && workspace.path !== workspaceId) return workspace;
          placed = true;
          const repos = (workspace.repos ?? []).flatMap((repo) => {
            if (repo.path !== repoPath) return [repo];
            return row === null ? [] : [row];
          });
          return { ...workspace, repos };
        });
        if (!placed) return false;
        stateGenRef.current += 1;
        // The action invalidated the host cache, so the next poll cannot answer
        // `unchanged` against this patched copy: forget the timestamp.
        generatedAtRef.current = null;
        const next = { ...current, workspaces };
        // Re-entering the panel must not show the row this click just moved.
        if (lastSnapshot !== null) lastSnapshot = { data: next, at: lastSnapshot.at, generatedAt: null };
        setData(next);
        setDataFresh(true);
        return true;
      }, []);

      const patchRepoState = React.useCallback(async (workspaceId, repoPath) => {
        const result = await call('/repo-state', postInit({ workspaceId, repo: repoPath }));
        return applyRow(workspaceId, repoPath, result.row ?? null);
      }, [applyRow]);

      /** Fetch every managed repo once so `ahead/behind` reflects the real remote. */
      const checkUpdates = React.useCallback(async () => {
        setFetching(true);
        setFetchError(null);
        try {
          const result = await call('/fetch', postInit({}));
          if (result.failed > 0) setFetchError(`${result.failed} 个仓库获取远端失败`);
          // The fetch moved remote refs, so this caller needs the new read, not
          // a cached one: `wait` makes the host refresh before answering.
          await refreshState({ reason: 'after-fetch', wait: true });
        } catch (caught) {
          setFetchError(caught.message || String(caught));
        } finally {
          setFetching(false);
        }
      }, [refreshState]);

      /**
       * 性能: one click starts the run, the next click stops it, posts the
       * summary to the host and shows the table. No console, no reload — the
       * entry spans of this mount are already in the buffer.
       */
      const togglePerf = async () => {
        if (!perfEnabled) {
          perfStart();
          setPerfRun(null);
          setPerfActive(true);
          return;
        }
        perfStop();
        setPerfActive(false);
        const cards = (data?.workspaces ?? []).reduce((count, workspace) => count + (workspace.repos?.length ?? 0), 0);
        const report = perfReport({
          cards,
          href: typeof location === 'undefined' ? '' : location.href,
          userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
        });
        const text = formatPerfReport(report);
        setPerfRun({ report, text, path: null, error: null, saving: true });
        try {
          const saved = await call('/perf', postInit(report));
          setPerfRun({ report, text, path: saved.path, error: null, saving: false });
        } catch (caught) {
          setPerfRun({ report, text, path: null, error: caught.message || String(caught), saving: false });
        }
      };

      /** Repos with pending work: what batch drafting rewrites, what the header counts. */
      const pendingTargets = React.useMemo(() => {
        const workspaces = data?.workspaces ?? [];
        const targets = [];
        for (const workspace of workspaces) {
          for (const repo of workspace.repos ?? []) {
            const groups = repo.groups ?? {};
            if ((groups.conflicts?.length ?? 0) > 0 || (repo.conflicted ?? 0) > 0) continue;
            const files = (groups.staged?.length ?? 0) + (groups.changes?.length ?? 0);
            if (files === 0) continue;
            targets.push({ workspaceId: workspace.id || workspace.path, repo });
          }
        }
        return targets;
      }, [data]);

      const suggesting = batchBusy === 'suggest';
      /**
       * Cards the running batch actually rewrites. Batch suggest visits every
       * managed repo, but clean ones fail with `empty` almost instantly, so
       * only the pending targets get the generating treatment.
       */
      const suggestPaths = React.useMemo(() => {
        if (!suggesting) return null;
        return new Set(pendingTargets.map((target) => target.repo.path));
      }, [suggesting, pendingTargets]);

      /** AI drafts across every managed repository. */
      const runBatch = async (action) => {
        batchBusyRef.current = action;
        setBatchBusy(action);
        setBatchNotice(null);
        try {
          // A running remote check fetches the same repos; let it settle first so
          // a repo never runs two concurrent fetches.
          if (action === 'onesync' && fetchPromiseRef.current) {
            try {
              await fetchPromiseRef.current;
            } catch { /* the background check reports its own error */ }
          }
          if (action === 'onesync') {
            // One request starts ONE host-side job; the loop below polls its
            // per-repo, per-stage snapshot so every card can show which of the
            // five stages it is on. 250ms is the smallest interval that still
            // looks live without turning the poll into a busy loop.
            syncCancelledRef.current = false;
            const started = await call('/autosync', postInit({}));
            if (!started || typeof started.jobId !== 'string') {
              // A host half from before 0.11 answers this call with a finished
              // result instead of a job id; say so instead of polling forever.
              throw new Error('面板与 host 版本不一致：重启 dsh 后再试完全同步');
            }
            setSyncJob({
              id: started.jobId,
              status: 'running',
              total: started.total,
              doneCount: 0,
              okCount: 0,
              skippedCount: 0,
              failedCount: 0,
              reusedFetch: started.reusedFetch,
              elapsedMs: 0,
              rows: [],
            });
            let snapshot = null;
            while (!syncCancelledRef.current) {
              snapshot = await call(`/autosync/${started.jobId}`);
              if (syncCancelledRef.current) return;
              setSyncJob(snapshot);
              if (snapshot.status !== 'running') break;
              await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
            }
            if (snapshot === null) return;
            const seconds = (snapshot.elapsedMs / 1000).toFixed(1);
            const parts = [`${snapshot.okCount} 同步`];
            if (snapshot.skippedCount > 0) parts.push(`${snapshot.skippedCount} 跳过`);
            if (snapshot.failedCount > 0) parts.push(`${snapshot.failedCount} 失败`);
            setBatchNotice(`完全同步：${parts.join(' / ')}（${seconds}s${snapshot.reusedFetch ? '，复用最近一次远端检查' : ''}）`);
            await refreshState({ reason: 'batch', wait: true });
            return;
          }
          const result = await call('/batch', postInit({ action }));
          const drafts = {};
          for (const row of result.results || []) {
            if (row.ok && typeof row.message === 'string') drafts[row.repo] = row.message;
          }
          setMessages((previous) => ({ ...previous, ...drafts }));
          setBatchNotice(`批量生成提交信息：${Object.keys(drafts).length} 条草稿${result.failedCount ? `，${result.failedCount} 个失败` : ''}`);
          await refreshState({ reason: 'batch', wait: true });
        } catch (caught) {
          setBatchNotice(`批量操作失败：${caught.message || String(caught)}`);
        } finally {
          batchBusyRef.current = null;
          setBatchBusy(null);
        }
      };

      React.useEffect(() => { loadIndex(false); }, [loadIndex]);

      /**
       * Remote check runs in the background after the panel is painted: the
       * buttons are usable immediately, `fetching` only feeds the spinner chip.
       * Keyed on "panel has state" (not on `data`) so a poll landing inside the
       * 150ms window cannot cancel the deferred check.
       */
      const panelReady = phase === 'panel' && data !== null;
      React.useEffect(() => {
        if (!panelReady || fetchedRef.current) return undefined;
        fetchedRef.current = true;
        // The promise exists for the whole deferred window: 完全同步 clicked
        // before the check starts still waits for it instead of racing a second
        // fetch on the same repositories.
        let timer;
        let settle;
        const pending = new Promise((resolvePromise) => { settle = resolvePromise; });
        void pending.finally(() => {
          if (fetchPromiseRef.current === pending) fetchPromiseRef.current = null;
        });
        fetchPromiseRef.current = pending;
        timer = setTimeout(() => { settle(checkUpdates()); }, 150);
        return () => {
          clearTimeout(timer);
          settle();
        };
      }, [panelReady, checkUpdates]);

      /** Background poll: 10s, only while the panel is visible and idle. */
      React.useEffect(() => {
        if (phase !== 'panel') return undefined;
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          if (batchBusyRef.current !== null) return;
          void refreshState({ quiet: true, reason: 'poll' });
        }, 10000);
        return () => clearInterval(timer);
      }, [phase, refreshState]);

      /** Window focus / tab again: refresh immediately, at most once per 2s. */
      React.useEffect(() => {
        if (phase !== 'panel') return undefined;
        const refreshSoon = () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          if (batchBusyRef.current !== null) return;
          const now = Date.now();
          if (now - lastFocusRefreshRef.current < 2000) return;
          lastFocusRefreshRef.current = now;
          void refreshState({ quiet: true, reason: 'focus' });
        };
        window.addEventListener('focus', refreshSoon);
        document.addEventListener('visibilitychange', refreshSoon);
        return () => {
          window.removeEventListener('focus', refreshSoon);
          document.removeEventListener('visibilitychange', refreshSoon);
        };
      }, [phase, refreshState]);

      const updateCount = React.useMemo(() => {
        const workspaces = data?.workspaces ?? [];
        return workspaces.reduce(
          (count, workspace) => count + (workspace.repos ?? []).filter((repo) => (repo.behind ?? 0) > 0).length,
          0,
        );
      }, [data]);

      const dirtyCount = React.useMemo(() => {
        const workspaces = data?.workspaces ?? [];
        return workspaces.reduce((count, workspace) => count + (workspace.repos ?? []).filter((repo) => {
          const groups = repo.groups ?? {};
          return (groups.staged?.length ?? 0) + (groups.changes?.length ?? 0) + (groups.conflicts?.length ?? 0) > 0;
        }).length, 0);
      }, [data]);

      /** Job rows by repo path, so each card finds its own five-stage state. */
      const syncByPath = React.useMemo(() => {
        const rows = syncJob?.rows ?? [];
        if (rows.length === 0) return null;
        return new Map(rows.map((row) => [row.repoPath, row]));
      }, [syncJob]);

      // Leaving the panel must stop the poll loop; the host job finishes anyway.
      React.useEffect(() => () => { syncCancelledRef.current = true; }, []);

      /** Hide one card; the card's own `run` wrapper refreshes the state after. */
      const hideRepo = React.useCallback(async (workspaceId, repoPath) => {
        const result = await call('/hidden-repos', postInit({ workspaceId, repo: repoPath, hidden: true }));
        setHidden(result.hiddenRepos || []);
        workspacesStaleRef.current = true;
        fetchedRef.current = false;
      }, []);

      const restoreHidden = async (path) => {
        try {
          const result = await call('/hidden-repos', postInit({ path, hidden: false }));
          setHidden(result.hiddenRepos || []);
          workspacesStaleRef.current = true;
          fetchedRef.current = false;
          await refreshState({ reason: 'action', wait: true });
        } catch (caught) {
          setError(caught.message || String(caught));
        }
      };

      const save = async (picked) => {
        setSaving(true);
        setError(null);
        try {
          const result = await call('/managed', postInit({
            workspaces: picked.map((workspace) => ({ id: workspace.id, path: workspace.path, title: workspace.title })),
          }));
          setManaged(result.managed.workspaces);
          setHidden(result.managed.hiddenRepos || []);
          const rejected = Array.isArray(result.rejected) ? result.rejected : [];
          workspacesStaleRef.current = true;
          fetchedRef.current = false;
          await loadIndex(false);
          // loadIndex clears `error`; report why an entry could not be added
          // after the screen has settled.
          if (rejected.length > 0) {
            setError(rejected.map((row) => `${row.path || row.id || '?'} 未加入：${row.reason}`).join('；'));
          }
        } catch (caught) {
          setError(caught.message || String(caught));
        } finally {
          setSaving(false);
        }
      };

      const syncLabel = dirtyCount > 0 ? `同步并提交 ${dirtyCount} 个` : '完全同步';

      /** The server's view of the schedule; null until the first `/state` lands. */
      const autoSync = data?.autoSync ?? null;

      /**
       * Save one periodic-sync change. The host writes `managed.json`, re-arms
       * the timer and answers with the applied state, so the popover can show
       * the new interval without waiting for the next poll.
       */
      const saveAutoSync = React.useCallback(async (patch) => {
        setScheduleSaving(true);
        setError(null);
        try {
          const saved = await call('/autosync-config', postInit(patch));
          setData((current) => (current === null ? current : { ...current, autoSync: saved }));
          if (lastSnapshot !== null && lastSnapshot.data) {
            lastSnapshot = { data: { ...lastSnapshot.data, autoSync: saved }, at: lastSnapshot.at, generatedAt: lastSnapshot.generatedAt };
          }
        } catch (caught) {
          setError(caught.message || String(caught));
        } finally {
          setScheduleSaving(false);
        }
      }, []);

      let body;
      if (phase === 'loading') {
        body = h('div', { className: 'wg-empty' }, '读取工作区…');
      } else if (phase === 'error') {
        body = h('div', { className: 'wg-empty' },
          h('div', { style: { marginBottom: 6 } }, '面板 API 没有响应，左侧仍可进入，但数据读不到。'),
          h('div', { className: 'wg-path', style: { marginBottom: 12 } }, error || ''),
          h('button', { className: 'wg-btn', onClick: () => loadIndex(true) }, '重试'));
      } else if (phase === 'picker') {
        body = workspaces.length === 0 && workspacesLoading
          ? h('div', { className: 'wg-empty' }, '读取工作区…')
          : h(WorkspacePicker, {
            workspaces,
            managed,
            hidden,
            onSave: save,
            onRestore: restoreHidden,
            onBack: () => { void loadIndex(false); },
            busy: saving,
            columnsPreference: preferredColumns,
            onColumnsChange: changeColumns,
            error,
          });
      } else if (data === null) {
        body = h(SkeletonStrip);
      } else {
        body = h(RepoGrid, {
          data,
          columns,
          onRefresh: refreshState,
          onPatchRepo: patchRepoState,
          onApplyRow: applyRow,
          fresh: dataFresh,
          stripRef,
          messages,
          onMessageChange: setCardMessage,
          generatingPaths: suggestPaths,
          syncByPath,
          hiddenCount: hidden.length,
          onHide: hideRepo,
          lastUpdated,
        });
      }

      /**
       * Builds the ⋯ menu from the same handlers the inline controls use, so the
       * folded actions never drift from the wide layout.
       */
      const openMoreMenu = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const items = [{
          label: fetching ? '检查中…' : '刷新',
          disabled: loading || fetching,
          onClick: () => { if (phase === 'panel') void checkUpdates(); else loadIndex(true); },
        }];
        if (phase === 'panel') {
          items.push({ label: perfActive ? '结束测量' : '性能测量', onClick: () => { void togglePerf(); } });
          items.push({ label: '管理工作区', onClick: openPicker });
        }
        if (lastUpdated) {
          items.push({ sep: true }, { label: `最近更新 ${lastUpdated}`, disabled: true });
        }
        setMoreMenu({ x: Math.max(8, rect.right - 220), y: rect.bottom + 4, items });
      };

      /**
       * One line that answers "is anything wrong, and how much". These facts used
       * to be three chips wedged between the sync button and the ⋯ menu, where they
       * pushed the actions apart at medium widths; the header's left edge was empty
       * and now carries the name plus this summary instead.
       */
      const summaryChip = (() => {
        // The picker shares the bar: it has no repo counts, but it does fetch, and
        // a silent 刷新 there was a lie before this badge existed.
        if (fetching) {
          return { dot: 'wg-dot-accent', label: '检查远端更新…', title: '正在向各仓库的远端查询是否有新提交' };
        }
        if (phase !== 'panel') return null;
        if (batchBusy === 'onesync' || syncJob != null) {
          return { dot: 'wg-dot-accent', label: '正在同步…', title: '完全同步进行中：抓取 → 提交 → rebase → 推送' };
        }
        if (fetchError) {
          return { dot: 'wg-dot-danger', label: '远端检查失败', title: fetchError };
        }
        const pending = [];
        if (dirtyCount > 0) pending.push(`${dirtyCount} 个待提交`);
        if (updateCount > 0) pending.push(`${updateCount} 个可更新`);
        if (pending.length === 0) {
          return { dot: 'wg-dot-ok', label: '全部干净', title: '所有托管仓库都没有待提交改动，也没有可拉取的远端提交' };
        }
        return {
          dot: dirtyCount > 0 ? 'wg-dot-warn' : 'wg-dot-accent',
          label: pending.join('，'),
          title: `${pending.join('，')}；点卡片内的提交 / 拉取处理单个仓库`,
        };
      })();

      return h('div', { className: 'wg-root', 'data-layout': layout },
        h('header', { className: 'wg-head', ref: headRef },
          h('h1', { className: 'wg-sr-only' }, PANEL_LABEL),
          h('span', { className: 'wg-brand' },
            h('span', { className: 'wg-brand-tile', 'aria-hidden': 'true' }, branchIcon()),
            h('span', { className: 'wg-brand-name' }, PANEL_LABEL)),
          summaryChip === null
            ? null
            : h(React.Fragment, null,
              h('span', { className: 'wg-sep', 'aria-hidden': 'true' }),
              h('span', {
                className: 'wg-chip',
                role: 'status',
                'aria-live': 'polite',
                title: summaryChip.title,
              }, h('span', { className: `wg-dot ${summaryChip.dot}` }), summaryChip.label)),
          h('span', { className: 'wg-grow' }),
          phase === 'panel' && suggesting
            ? h('span', {
              className: 'wg-chip wg-chip-busy',
              role: 'status',
              'aria-live': 'polite',
              title: '模型正在为有更改的仓库生成 commit message 草稿',
            },
            h('span', { className: 'wg-spinner wg-spinner-violet', 'aria-hidden': 'true' }),
            `正在生成提交信息${pendingTargets.length > 0 ? `（${pendingTargets.length} 个仓库）` : ''}…`)
            : null,
          phase === 'panel' && syncJob
            ? h(SyncProgress, { job: syncJob })
            : null,
          phase !== 'picker'
            ? h('button', {
              className: `wg-btn wg-btn-violet${suggesting ? ' wg-btn-busy' : ''}`,
              disabled: batchBusy !== null || phase === 'error',
              title: '用模型为每个有变更的仓库生成 commit message 草稿',
              onClick: () => runBatch('suggest'),
            }, suggesting
              ? h(React.Fragment, null,
                h('span', { className: 'wg-spinner wg-spinner-violet', 'aria-hidden': 'true' }),
                '生成中…')
              : '✦ 批量生成提交信息')
            : null,
          // The whole batch flow behind one click: fetch -> draft + commit ->
          // rebase -> push, for every managed repository. The only primary
          // button in the bar, because it is the only one that pushes.
          phase !== 'picker'
            ? h('button', {
              className: 'wg-btn wg-btn-primary wg-btn-sync',
              disabled: batchBusy !== null || phase === 'error',
              title: '所有托管仓库：抓取远端 → 有变更就生成提交信息并提交 → rebase 合并远端 → 推送（无 upstream 或分叉未解时跳过）',
              onClick: () => runBatch('onesync'),
            }, h(React.Fragment, null, syncIcon(), batchBusy === 'onesync' ? '同步中…' : syncLabel))
            : null,
          // The same job on a timer. The clock button carries the state (accent
          // when armed) and opens one popover with the switch and the interval.
          phase !== 'picker'
            ? h('div', { className: 'wg-sched' },
              h('button', {
                className: 'wg-btn wg-sched-btn',
                'data-on': autoSync?.enabled === true ? 'true' : 'false',
                'aria-haspopup': 'dialog',
                'aria-expanded': scheduleOpen ? 'true' : 'false',
                title: autoSync?.enabled
                  ? `周期完全同步已开启：每 ${autoSync.minutes} 分钟`
                  : '设置周期完全同步（当前关闭）',
                disabled: phase === 'error',
                onClick: () => setScheduleOpen((open) => !open),
              }, clockIcon()),
              scheduleOpen
                ? h(SchedulePopover, {
                  value: autoSync,
                  saving: scheduleSaving,
                  onChange: saveAutoSync,
                  onClose: () => setScheduleOpen(false),
                })
                : null)
            : null,
          phase === 'panel' && lastUpdated
            ? h('span', {
              className: 'wg-updated wg-secondary',
              title: stateRefreshing
                ? '卡片来自缓存，宿主正在后台刷新最新状态'
                : '最近一次成功读取仓库状态的时间',
            }, stateRefreshing ? `最近更新 ${lastUpdated} · 更新中…` : `最近更新 ${lastUpdated}`)
            : null,
          phase === 'panel' || phase === 'error'
            ? h('button', {
              className: 'wg-btn',
              disabled: loading || fetching,
              onClick: () => { if (phase === 'panel') void checkUpdates(); else loadIndex(true); },
            }, fetching ? '检查中…' : '刷新')
            : null,
          phase === 'panel'
            ? h('button', {
              className: `wg-btn${perfActive ? ' wg-btn-rec' : ''} wg-secondary`,
              title: perfActive
                ? '结束测量：把这次记录存到 managed.json 同目录，并在这里显示数字'
                : '测量这个面板的响应速度：点开始，按提示点几下，再点结束',
              'aria-pressed': perfActive ? 'true' : 'false',
              onClick: () => { void togglePerf(); },
            }, perfActive ? '■ 结束测量' : '⏱ 性能')
            : null,
          phase === 'panel'
            ? h('button', { className: 'wg-btn wg-secondary', onClick: openPicker }, '管理工作区')
            : null,
          // Density overflow: the same controls, one row high, for windows where
          // the inline bar would wrap and push the workbench down.
          phase === 'panel' || phase === 'error'
            ? h('button', {
              className: 'wg-btn wg-more',
              'aria-haspopup': 'menu',
              'aria-label': '更多操作',
              title: '更多操作',
              onClick: openMoreMenu,
            }, '⋯')
            : null),
        error && phase === 'panel' ? h('div', { className: 'wg-error', style: { padding: '0 20px' } }, error) : null,
        batchNotice ? h('div', { className: 'wg-batch-note', role: 'status' }, batchNotice) : null,
        perfActive
          ? h('div', { className: 'wg-batch-note wg-perf-note', role: 'status' },
            '测量中：① 点「刷新」 → ② 点一个文件的「＋」暂存 → ③ 在提交框里打 20 个字 → ④ 点一个文件名打开 diff，然后点右上角「■ 结束测量」。')
          : null,
        h('div', { className: 'wg-body' }, body),
        moreMenu ? h(Menu, { menu: moreMenu, onClose: () => setMoreMenu(null) }) : null,
        perfRun ? h(PerfDialog, { result: perfRun, onClose: () => setPerfRun(null) }) : null);
    }

    function apply(ctx) {
      injectStyle();
      try {
        document.documentElement.dataset.dshWorkaroundGit = '1';
      } catch { /* noop */ }
      // Bound whether or not the flag is on: a disabled report answers with the
      // one-line hint, which beats documenting the flag in a second place.
      try {
        window.__wgPerfReport = perfReport;
        window.__wgPerfClear = perfClear;
      } catch { /* noop */ }
      const slots = ctx && ctx.slots;
      if (!slots || typeof slots.register !== 'function') {
        ctx?.logger?.info?.('[workaround-git] slots unavailable; panel not registered');
        return;
      }
      try {
        slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID, locale: undefined }, Page));
        slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 45, label: () => PANEL_LABEL,
        }, icon));
        ctx?.logger?.info?.('[workaround-git] sidebar entry + page registered');
      } catch (error) {
        ctx?.logger?.warn?.('[workaround-git] panel registration failed: ' + (error && error.message));
      }
    }

    exports.name = 'dsh-workaround-git-client';
    exports.inject = ['slots', 'layout'];
    exports.apply = apply;
    // Pure ordering helper, exported for test/client-order.test.mjs.
    exports.compareRepoCards = compareRepoCards;
    return module.exports;
  },
});
