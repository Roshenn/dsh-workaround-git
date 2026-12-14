/**
 * Published manifest integrity.
 *
 * The host loader reads `package.json` with `JSON.parse`, so a UTF-8 byte-order
 * mark makes the whole panel fail to start with "is not valid JSON" — and npm
 * happily publishes the broken manifest, because the publish path never parses
 * it strictly. 0.25.0 shipped exactly that way.
 *
 * Assert the raw bytes: PowerShell's JSON reader tolerates a BOM, Node's does
 * not, so a parsed-object assertion is not enough to catch this.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MANIFEST = new URL('../package.json', import.meta.url);

test('package.json is strict JSON with no byte-order mark', () => {
  const raw = readFileSync(MANIFEST);
  assert.deepEqual(
    [...raw.subarray(0, 3)],
    [0x7b, 0x0a, 0x20],
    'manifest must start with "{", not a BOM or padding',
  );
  const parsed = JSON.parse(raw.toString('utf8'));
  assert.equal(parsed.name, 'dsh-workaround-git');
  assert.match(parsed.version, /^\d+\.\d+\.\d+/);
});

test('the published file set still ships the manifest and both halves', () => {
  const parsed = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  for (const entry of ['lib', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md']) {
    assert.ok(parsed.files.includes(entry), `files[] must ship ${entry}`);
  }
});
