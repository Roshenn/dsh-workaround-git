/**
 * Plugin wiring: the host half registers five tools and executes against the
 * session workspace resolved through `workingDirectory`.
 *
 * `@deepseek-ai/dsh-tools` is a peer dependency supplied by the harness, so the
 * test swaps in a contract stub through a loader hook.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { writeFileSync } from 'node:fs';
import { makeWorkspace } from './fixtures.mjs';

register('./stub/loader.mjs', import.meta.url);

const plugin = await import('../lib/index.js');

const ws = makeWorkspace();
test.after(() => ws.dispose());

function mount(root) {
  const registered = new Map();
  const ctx = {
    tools: {
      register(definition) {
        if (registered.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
    workingDirectory: {
      async ensure() {
        return root;
      },
    },
  };
  plugin.apply(ctx, {});
  return registered;
}

const exec = () => ({ agent: {}, signal: new AbortController().signal });

test('plugin exports the cordis contract', () => {
  assert.equal(plugin.name, 'dsh-workaround-git');
  assert.deepEqual(plugin.inject, ['tools', 'workingDirectory']);
  assert.equal(typeof plugin.apply, 'function');
});

test('apply registers the git_workspace_* tools', () => {
  const tools = mount(ws.root);
  assert.deepEqual(
    [...tools.keys()].sort(),
    [
      'git_workspace_changes',
      'git_workspace_commit',
      'git_workspace_conflicts',
      'git_workspace_push',
      'git_workspace_restore',
      'git_workspace_stage',
      'git_workspace_status',
      'git_workspace_sync',
    ],
  );
  for (const definition of tools.values()) {
    assert.equal(typeof definition.description, 'string');
    assert.ok(definition.description.length > 20, `${definition.name} needs a real description`);
    assert.equal(typeof definition.output.render, 'function');
  }
});

test('git_workspace_status resolves the session workspace and renders text', async () => {
  const tools = mount(ws.root);
  const tool = tools.get('git_workspace_status');
  const value = await tool.execute({}, exec());

  assert.equal(value.ok, true);
  assert.ok(value.repos.includes('app-dirty'), `repos: ${value.repos.join(', ')}`);
  assert.match(value.text, /\| repo \| branch \|/);

  const blocks = tool.output.render({}, value);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[0].text, value.text);
});

test('git_workspace_status accepts a root inside the session workspace', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_status').execute({ root: ws.paths.app }, exec());
  assert.deepEqual(value.repos, ['app'], 'scanning one repo root must report exactly that repo');
});

test('an explicit root outside the session workspace is refused', async () => {
  const tools = mount(ws.root);
  await assert.rejects(
    () => tools.get('git_workspace_status').execute({ root: 'C:\\Windows' }, exec()),
    /inside the session workspace/,
  );
});

test('a skipped dirty repo does not fail the batch', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_sync').execute({ dryRun: true }, exec());
  assert.equal(value.ok, true, 'skip is a reported decision, not a failure');
  assert.match(value.text, /skipped/);
});

test('git_workspace_commit reports unknown keys as a failed call', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_commit').execute({ messages: { typo: 'test: x' }, dryRun: true }, exec());
  assert.equal(value.ok, false);
  assert.match(value.text, /Unknown repo keys/);
  assert.match(value.text, /typo/);
});

test('git_workspace_commit commits per-repo messages and reports unknown keys', async () => {
  writeFileSync(`${ws.paths.dirty}/plugin-test.txt`, 'x\n');
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_commit').execute({
    messages: { 'app-dirty': 'test: plugin path commit', typo: 'test: nope' },
    dryRun: true,
  }, exec());

  assert.match(value.text, /would-commit/);
  assert.match(value.text, /Unknown repo keys/);
  assert.equal(value.ok, false, 'a key that matched nothing means part of the request did not happen');
  assert.deepEqual(value.repos, ['app-dirty']);
});

test('git_workspace_sync dry run does not touch repos', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_sync').execute({ dryRun: true }, exec());
  assert.match(value.text, /would-sync/);
});

test('non-agent callers fall back to process.cwd()', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_status').execute({}, { signal: new AbortController().signal });
  assert.equal(typeof value.text, 'string');
});

test('git_workspace_conflicts reports a clean workspace as having nothing to resolve', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_conflicts').execute({ action: 'list' }, exec());
  assert.equal(value.ok, true);
  assert.match(value.text, /No merge, rebase, cherry-pick or revert in progress/);
});

test('git_workspace_stage stages the named file and git_workspace_restore previews a discard', async () => {
  const tools = mount(ws.root);
  const staged = await tools.get('git_workspace_stage').execute({
    files: { 'app-dirty': ['README.md'] },
    action: 'stage',
  }, exec());
  assert.equal(staged.ok, true, staged.text);
  assert.deepEqual(staged.repos, ['app-dirty']);
  assert.match(staged.text, /\*\*stage\*\*/);

  const preview = await tools.get('git_workspace_restore').execute({
    files: { 'app-dirty': ['README.md'] },
    action: 'discard',
    dryRun: true,
  }, exec());
  assert.equal(preview.ok, true, preview.text);
  assert.match(preview.text, /would-discard/);
});

test('git_workspace_restore refuses a discard without confirm: true', async () => {
  const tools = mount(ws.root);
  const value = await tools.get('git_workspace_restore').execute({
    files: { 'app-dirty': ['README.md'] },
    action: 'discard',
  }, exec());
  assert.equal(value.ok, false);
  assert.match(value.text, /confirm: true/);
});

/** A 0.2.x Host: Connection fences every request through `requestRejection`. */
const legacyConnection = () => ({ requestRejection: () => undefined });
/** A 0.3+ Host: Connection admits per route, so the route itself carries `auth`. */
const modernConnection = () => ({ admit: () => ({ peer: {} }) });

/**
 * Mount the panel API against a fake host and report what got registered.
 *
 * `services` maps each service name to its fake, so a test can prove the route
 * appears only where admission can fence it — and that both the 0.2 shape
 * (`requestRejection`) and the 0.3 shape (per-route `auth`) mount.
 */
function mountPanel(services = {}) {
  const disposers = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { register: () => () => {} },
    workingDirectory: { async ensure() { return ws.root; } },
    effect(fn, label) {
      const dispose = fn();
      disposers.push([label, dispose]);
      return dispose;
    },
    // Not injected `webServer`/`connection`: `get` is how mountApi probes a host
    // that may not expose them, exactly as the real Cordis context does.
    get(name) {
      return services[name];
    },
    inject(names, callback) {
      // The Loader calls this back once every service exists; here the caller
      // has already declared which ones do.
      if (names.every((name) => name in services)) callback(ctx);
      return () => {};
    },
  };
  plugin.apply(ctx, {});
  const routes = services.webServer?.routes ?? [];
  return { routes, disposers };
}

function fakeWebServer() {
  const routes = [];
  return {
    routes,
    register(route) {
      routes.push(route);
      return () => {};
    },
  };
}

test('the panel route mounts only where a web server and a fence both exist', () => {
  assert.equal(mountPanel().routes.length, 0, 'no host services: tools only, no panel');
  assert.equal(
    mountPanel({ webServer: fakeWebServer() }).routes.length,
    0,
    'a web server without a fence must not expose git over HTTP',
  );
  assert.equal(
    mountPanel({ connection: legacyConnection() }).routes.length,
    0,
    'a fence without a web server has nothing to mount',
  );
  assert.equal(
    mountPanel({ webServer: fakeWebServer(), connection: {} }).routes.length,
    0,
    'a connection service that cannot fence is not a fence',
  );

  for (const [label, connection] of [['0.2', legacyConnection()], ['0.3', modernConnection()]]) {
    const wired = mountPanel({ webServer: fakeWebServer(), connection });
    assert.equal(wired.routes.length, 1, `${label}: one prefix route once both services exist`);
    assert.equal(wired.routes[0].kind, 'prefix');
    assert.equal(wired.routes[0].path, '/workaround-git');
    assert.equal(typeof wired.routes[0].handler, 'function');
    assert.equal(wired.disposers.length, 2, `${label}: the route and the periodic timer each live inside an effect`);
    assert.deepEqual(
      wired.disposers.map(([label]) => label),
      ['dsh-workaround-git: periodic full sync', 'dsh-workaround-git: panel api'],
      'a reload disposes the timer before the route',
    );
  }
});

test('a 0.3 host fences the route instead of the handler', () => {
  // DSH 0.3 removed `connection.requestRejection`: admission happens before the
  // handler runs, so the route must declare `auth: 'required'` and the handler
  // must not answer 503 for the fence it no longer owns.
  const modern = mountPanel({ webServer: fakeWebServer(), connection: modernConnection() });
  assert.equal(modern.routes[0].auth, 'required', 'the route carries the fence');
  // A 0.2 host has no route-level `auth`; the handler still does the fencing.
  const legacy = mountPanel({ webServer: fakeWebServer(), connection: legacyConnection() });
  assert.equal(legacy.routes[0].auth, undefined, 'the 0.2 route leaves admission to Connection');
});

/** Drive one mounted handler with a fake request and report the response. */
async function invoke(route, { url = '/workaround-git/nope', method = 'GET' } = {}) {
  const req = { url, method, headers: {}, on() {} };
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      Object.assign(this.headers, headers ?? {});
    },
    end(chunk) {
      this.body = chunk ?? '';
    },
  };
  await route.handler(req, res, {});
  return { status: res.statusCode, body: res.body };
}

test('the panel handler answers JSON on a 0.3 host instead of refusing every request', async () => {
  const modern = mountPanel({ webServer: fakeWebServer(), connection: modernConnection() });
  const response = await invoke(modern.routes[0]);
  assert.equal(response.status, 404, 'an unknown route is a JSON 404, not the old 503 fence failure');
  assert.match(response.body, /"ok":false/);
});

test('a 0.2 host still refuses a request its fence rejects', async () => {
  const refusing = mountPanel({
    webServer: fakeWebServer(),
    connection: { requestRejection: () => 401 },
  });
  const response = await invoke(refusing.routes[0]);
  assert.equal(response.status, 401);
  assert.match(response.body, /"code":"unauthorized"/);
});

test('a host without an effect scope keeps the tools but schedules nothing', () => {
  // The headless ctx used by `mount()` has neither `effect` nor `on`; the plugin
  // must still register its tools instead of throwing the mount away.
  const tools = mount(ws.root);
  assert.equal(tools.size, 8);
});
