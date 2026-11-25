/**
 * The panel API's access gate.
 *
 * Every route under `/workaround-git` reads workspace paths and runs git on the
 * user's behalf, so Connection's trust fence has to answer before any of them.
 * These tests drive the handler directly with a fake request/response: the gate
 * is the unit under test, and a refused request must never reach a route.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiHandler } from '../lib/api.mjs';

/** Minimal `node:http` response stand-in: records the status and the JSON body. */
function fakeRes() {
  const seen = { status: 0, headers: {}, body: '' };
  return {
    seen,
    writeHead(status, headers) {
      seen.status = status;
      seen.headers = headers ?? {};
      return this;
    },
    end(body) {
      if (typeof body === 'string') seen.body = body;
      return this;
    },
  };
}

/** Run one request through a handler whose `connection` service answers `rejection`. */
async function call({ rejection, hasService = true, url = '/workaround-git/api/health', headers = {} }) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name !== 'connection') return undefined;
      if (!hasService) return undefined;
      return { requestRejection: () => rejection };
    },
  };
  const res = fakeRes();
  await createApiHandler(ctx)({ method: 'GET', url, headers }, res);
  const payload = res.seen.body === '' ? undefined : JSON.parse(res.seen.body);
  return { status: res.seen.status, payload };
}

test('an unauthenticated caller is refused with 401', async () => {
  const { status, payload } = await call({ rejection: 401 });
  assert.equal(status, 401);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'unauthorized');
});

test('a caller from another origin is refused with 403', async () => {
  const { status, payload } = await call({ rejection: 403 });
  assert.equal(status, 403);
  assert.equal(payload.error.code, 'forbidden');
});

test('a host with no connection service answers 503 instead of serving git', async () => {
  const { status, payload } = await call({ hasService: false });
  assert.equal(status, 503);
  assert.equal(payload.error.code, 'access-check-unavailable');
});

test('the gate runs before the URL is parsed, so a refused caller learns no route shape', async () => {
  const { status, payload } = await call({ rejection: 403, url: 'http://[' });
  assert.equal(status, 403, 'a forged URL must not turn a 403 into a 400');
  assert.equal(payload.error.code, 'forbidden');
});

test('the gate refuses data routes, not just the health probe', async () => {
  for (const url of ['/workaround-git/api/workspaces', '/workaround-git/api/state', '/workaround-git/api/commit']) {
    const { status } = await call({ rejection: 401, url });
    assert.equal(status, 401, `${url} must be refused by the gate`);
  }
});

test('a request the fence admits reaches its route', async () => {
  const { status, payload } = await call({ rejection: undefined });
  assert.equal(status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.data.plugin, 'dsh-workaround-git');
});

test('the prefix is stripped, so the mounted path and the internal path agree', async () => {
  // The handler is mounted as one prefix route; a request that arrives without
  // the prefix (older client, direct call) must not resolve to a route by luck.
  const { status } = await call({ rejection: undefined, url: '/api/health' });
  assert.equal(status, 200, 'the handler still accepts a bare /api/health');
});
