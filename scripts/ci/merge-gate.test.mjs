import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gateFailures } from './merge-gate.mjs';

const SCRIPT = fileURLToPath(new URL('./merge-gate.mjs', import.meta.url));
const WORKFLOW = new URL('../../.github/workflows/test.yml', import.meta.url);

const needs = (changes, jobs) => ({
  changes: { result: 'success', outputs: changes },
  ...Object.fromEntries(Object.entries(jobs).map(([k, result]) => [k, { result, outputs: {} }])),
});

test('passes when affected jobs succeed and unaffected ones are skipped', () => {
  assert.deepEqual(
    gateFailures(needs({ server: 'true', app: 'false' }, { server: 'success', app: 'skipped' })),
    [],
  );
});

test('passes a docs-only PR, where every job is legitimately skipped', () => {
  assert.deepEqual(gateFailures(needs({ server: 'false' }, { server: 'skipped' })), []);
});

for (const result of ['failure', 'cancelled']) {
  test(`refuses a job that ended in ${result}, whatever its filter says`, () => {
    assert.equal(gateFailures(needs({ server: 'true' }, { server: result })).length, 1);
    assert.equal(gateFailures(needs({ server: 'false' }, { server: result })).length, 1);
  });

  test(`refuses everything when change detection ended in ${result}`, () => {
    const input = needs({}, { server: 'skipped' });
    input.changes.result = result;
    assert.match(gateFailures(input)[0], /^changes:/);
  });
}

test('refuses a skipped job whose area changed or whose filter is missing', () => {
  assert.equal(gateFailures(needs({ server: 'true' }, { server: 'skipped' })).length, 1);
  assert.equal(gateFailures(needs({}, { server: 'skipped' })).length, 1);
  assert.equal(gateFailures(needs({ server: '' }, { server: 'skipped' })).length, 1);
});

test('refuses a filtered area the gate does not wait for', () => {
  assert.match(
    gateFailures(needs({ server: 'true', app: 'true' }, { server: 'success' }))[0],
    /^app:/,
  );
});

test('refuses missing input rather than passing vacuously', () => {
  assert.equal(gateFailures({}).length, 1);
  assert.equal(gateFailures(needs({}, {})).length, 1);
});

test('CLI exit status follows the verdict', () => {
  const run = (NEEDS) =>
    spawnSync(process.execPath, [SCRIPT], { env: { ...process.env, NEEDS }, encoding: 'utf8' });
  assert.equal(run(JSON.stringify(needs({ server: 'true' }, { server: 'success' }))).status, 0);
  const red = run(JSON.stringify(needs({ server: 'true' }, { server: 'failure' })));
  assert.equal(red.status, 1);
  assert.match(red.stderr, /::error title=Merge gate::server: failure/);
  assert.equal(run('').status, 1);
});

// A job added to the workflow but not to the gate would run, fail, and block nothing.
test('the gate waits for every other job in test.yml', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');
  const jobs = [...yml.slice(yml.indexOf('\njobs:')).matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]);
  const gate = yml.slice(yml.indexOf('\n  merge-gate:'));
  const waited = gate.match(/^ {4}needs: \[([^\]]+)\]/m)[1].split(',').map((s) => s.trim());
  assert.deepEqual(waited.sort(), jobs.filter((j) => j !== 'merge-gate').sort());
});
