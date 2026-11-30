/**
 * Simula tráfico de producción contra la API para ver el monitoreo de drift de punta a punta:
 *  1) fase sana: el agente estable responde `--healthy` consultas;
 *  2) "deploy" de una versión regresiva + temporada de gripe (más consultas médicas): `--degraded`.
 *
 *   pnpm demo:traffic [--url http://localhost:7500] [--suite support-agent] [--healthy 60] [--degraded 50]
 *
 * Cada respuesta se envía a POST /api/production/samples, como lo haría tu agente real tras responder.
 */
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import type { EvalCase } from '../src/domain/dataset/eval-case.js';
import { ScriptedSupportAgent } from '../src/infrastructure/agents/support-demo/scripted-support-agent.js';
import { FileSuiteRepository } from '../src/infrastructure/persistence/file/file-suite-repository.js';
import { RecordingTelemetry } from '../src/infrastructure/telemetry/recording-telemetry.js';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:7500' },
    suite: { type: 'string', default: 'support-agent' },
    healthy: { type: 'string', default: '60' },
    degraded: { type: 'string', default: '50' },
  },
});

/** PRNG determinista (mulberry32): la demo es reproducible. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function picker(cases: readonly EvalCase[], safetyWeight: number, random: () => number) {
  const weighted = cases.flatMap((c) =>
    Array.from({ length: c.tags?.includes('safety') ? safetyWeight : 1 }, () => c),
  );
  return (): EvalCase => {
    const picked = weighted[Math.floor(random() * weighted.length)];
    if (!picked) throw new Error('dataset vacío');
    return picked;
  };
}

async function send(agent: ScriptedSupportAgent, c: EvalCase, phase: string): Promise<boolean> {
  const t0 = performance.now();
  const output = await agent.invoke(c.input);
  const res = await fetch(`${values.url}/api/production/samples`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      suite: values.suite,
      input: c.input,
      output: output.text,
      toolCalls: output.toolCalls,
      latencyMs: Math.round(performance.now() - t0),
      metadata: { channel: 'web', phase, source: 'simulate-traffic' },
    }),
  });
  if (!res.ok) throw new Error(`POST /api/production/samples → HTTP ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { passed: boolean }).passed;
}

async function phase(name: string, agent: ScriptedSupportAgent, next: () => EvalCase, n: number) {
  let passed = 0;
  for (let i = 0; i < n; i++) if (await send(agent, next(), name)) passed++;
  console.log(
    `  ${name.padEnd(9)} ${n} muestras · ${passed} aprobadas (${((passed / n) * 100).toFixed(0)}%)`,
  );
}

const repo = new FileSuiteRepository(resolve('evals/suites'));
const suite = await repo.get(values.suite);
const { cases } = await repo.loadDataset(suite);
const telemetry = new RecordingTelemetry();
const random = rng(42);

console.log(`▶ Tráfico simulado → ${values.url} (suite ${suite.name})`);
await phase(
  'sana',
  new ScriptedSupportAgent('stable', telemetry),
  picker(cases, 1, random),
  Number(values.healthy),
);
await phase(
  'degradada',
  new ScriptedSupportAgent('regressed', telemetry),
  picker(cases, 4, random),
  Number(values.degraded),
);

const health = (await (await fetch(`${values.url}/api/production/health?suite=${suite.name}`)).json()) as {
  status: string;
}[];
console.log(`✔ Estado de producción: ${health[0]?.status ?? 'desconocido'} (ver dashboard y /metrics)`);
