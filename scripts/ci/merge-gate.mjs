#!/usr/bin/env node
// Decides the `Merge gate` job in .github/workflows/test.yml: the one status check the ruleset
// on `main` requires.
//
// GitHub counts a skipped job as passing. That is right for a job whose area didn't change, but
// jobs are also skipped when a job they need fails, so a broken `changes` job would skip every
// suite and leave the PR green with nothing tested. The rule is therefore: a skip is accepted
// only when `changes` itself succeeded and said, explicitly, that the area is unaffected.
//
// Every gated job must be named after its `changes` output.
import { pathToFileURL } from 'node:url';

/**
 * @param {Record<string, { result: string, outputs?: Record<string, string> }>} needs
 * @returns {string[]} one line per reason to refuse the merge; empty means pass
 */
export function gateFailures(needs) {
  const { changes, ...jobs } = needs ?? {};
  if (!changes) return ['changes: missing from the gate job\'s `needs`'];
  if (changes.result !== 'success') return [`changes: ${changes.result}, so no skip can be trusted`];

  const names = Object.keys(jobs);
  if (names.length === 0) return ['no test jobs in the gate job\'s `needs`'];

  const failures = [];
  for (const area of Object.keys(changes.outputs ?? {})) {
    if (!(area in jobs)) failures.push(`${area}: has a filter but is not in the gate job's \`needs\``);
  }
  for (const name of names) {
    const { result } = jobs[name];
    const affected = changes.outputs?.[name];
    if (result === 'success') continue;
    if (result === 'skipped' && affected === 'false') continue;
    failures.push(
      result === 'skipped'
        ? `${name}: skipped although its area is not marked unaffected (filter: ${affected ?? 'missing'})`
        : `${name}: ${result}`,
    );
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.NEEDS) {
    console.error('::error::NEEDS is not set (expected toJSON(needs))');
    process.exit(1);
  }
  const needs = JSON.parse(process.env.NEEDS);
  for (const [name, { result }] of Object.entries(needs)) console.log(`${name}: ${result}`);
  const failures = gateFailures(needs);
  for (const failure of failures) console.error(`::error title=Merge gate::${failure}`);
  if (failures.length > 0) process.exit(1);
  console.log('Merge gate passed');
}
