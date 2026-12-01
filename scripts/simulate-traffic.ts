/**
 * Simula tráfico de producción contra la API para ver el monitoreo de drift de punta a punta:
 *  1) fase sana: el agente estable responde `--healthy` consultas;
 *  2) "deploy" de una versión regresiva + temporada de gripe (más consultas médicas): `--degraded`.
 *
 *   pnpm demo:traffic [--url http://localhost:7500] [--suite support-agent] [--healthy 60] [--degraded 50]
 *   pnpm demo:traffic --healthy 0 --degraded 0 --extra examples/11-cobertura/trafico-nuevo.jsonl --extra-count 40
 *     (--extra: consultas fuera del dataset, una por línea {"input": "…"}; las responde el agente estable)
 *
 * Cada respuesta se envía a POST /api/production/samples, como lo haría tu agente real tras responder.
 * Con AUTH_MODE=api_key: API_KEY=<clave con rol ingest> pnpm demo:traffic (la ingesta tiene límite de
 * tasa por clave; el simulador respeta Retry-After).
 */
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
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
    extra: { type: 'string' },
    'extra-count': { type: 'string', default: '30' },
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

const apiKey = process.env['API_KEY'];
const headers: Record<string, string> = {
  'content-type': 'application/json',
  ...(apiKey && { authorization: `Bearer ${apiKey}` }),
};

async function post(body: string): Promise<Response> {
  for (;;) {
    const res = await fetch(`${values.url}/api/production/samples`, { method: 'POST', headers, body });
    if (res.status !== 429) return res;
    // Límite de tasa: espera lo que indique el servidor y reintenta.
    await new Promise((r) => setTimeout(r, Number(res.headers.get('retry-after') ?? '1') * 1000));
  }
}

async function send(agent: ScriptedSupportAgent, c: EvalCase, phase: string): Promise<boolean> {
  const t0 = performance.now();
  const output = await agent.invoke(c.input);
  const res = await post(
    JSON.stringify({
      suite: values.suite,
      input: c.input,
      output: output.text,
      toolCalls: output.toolCalls,
      latencyMs: Math.round(performance.now() - t0),
      metadata: { channel: 'web', phase, source: 'simulate-traffic' },
    }),
  );
  if (!res.ok) throw new Error(`POST /api/production/samples → HTTP ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { passed: boolean }).passed;
}

async function phase(name: string, agent: ScriptedSupportAgent, next: () => EvalCase, n: number) {
  if (n <= 0) return;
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

// Tráfico con temas que el dataset no cubre (para la demo de cobertura).
if (values.extra) {
  const extra = (await readFile(values.extra, 'utf8'))
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('//'))
    .map((l, i): EvalCase => ({
      id: `extra-${String(i)}`,
      input: (JSON.parse(l) as { input: string }).input,
    }));
  await phase(
    'nueva',
    new ScriptedSupportAgent('stable', telemetry),
    picker(extra, 1, random),
    Number(values['extra-count']),
  );
}

const healthRes = await fetch(`${values.url}/api/production/health?suite=${suite.name}`, { headers });
if (healthRes.ok) {
  const health = (await healthRes.json()) as { status: string }[];
  console.log(`✔ Estado de producción: ${health[0]?.status ?? 'desconocido'} (ver dashboard y /metrics)`);
} else {
  // Una clave de ingesta no puede leer: es lo esperado (mínimo privilegio).
  console.log('✔ Tráfico enviado. Consulta la salud en el dashboard (la clave de ingesta no puede leerla).');
}
