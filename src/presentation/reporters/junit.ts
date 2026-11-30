import type { EvalRun } from '../../domain/run/eval-run.js';

const xml = (s: string): string =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** JUnit XML: cada caso es un test, así cualquier CI muestra los fallos de forma nativa. */
export function renderJUnit(run: EvalRun): string {
  const cases = run.results.map((r) => {
    const attrs = `classname="${xml(run.suite)}" name="${xml(r.caseId)}" time="${(r.latencyMs / 1000).toFixed(3)}"`;
    if (r.error !== undefined) return `    <testcase ${attrs}><error message="${xml(r.error)}"/></testcase>`;
    if (r.passed) return `    <testcase ${attrs}/>`;
    const detail = r.scores
      .filter((s) => !s.passed && s.skipped !== true)
      .map((s) => `${s.scorer}: ${s.reason}`);
    const message = xml(detail[0] ?? 'fallo');
    return `    <testcase ${attrs}><failure message="${message}">${xml(`${detail.join('\n')}\ntraceId=${r.traceId}`)}</failure></testcase>`;
  });
  const s = run.summary;
  const errors = s?.errored ?? 0;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites name="agent-evals">',
    `  <testsuite name="${xml(run.suite)}" tests="${s?.total ?? 0}" failures="${(s?.failed ?? 0) - errors}" errors="${errors}">`,
    ...cases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}
