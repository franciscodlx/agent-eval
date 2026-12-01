// Prueba de carga de la ingesta de producción con k6 (verifica los SLOs de ops/prometheus/slo.yml).
//
//   docker run --rm --network agent-evals_default -v "$PWD/ops/load:/scripts:ro" grafana/k6:0.57.0 run \
//     -e BASE=http://evals:7500 -e API_KEY=<clave con rol ingest> /scripts/ingest.js
//
// Escenarios (la misma clave, como el backend real de un agente):
//   steady: 15 req/s durante 30 s, por debajo del límite de tasa (20 req/s sostenido, ráfaga 40).
//           SLO: 0 errores de servidor, 0 rechazos por límite, p95 < 250 ms.
//   burst:  60 req/s durante 10 s, por encima del límite. El límite debe responder 429 (nunca 5xx)
//           y lo aceptado debe seguir rápido: la protección funciona sin degradar el servicio.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE || 'http://localhost:7500';
const API_KEY = __ENV.API_KEY;
if (!API_KEY) throw new Error('Falta API_KEY (clave con rol ingest)');

const rateLimited = new Counter('rate_limited');
const serverErrors = new Counter('server_errors');

// 429 es una respuesta esperada (protección), no un fallo de la petición.
http.setResponseCallback(http.expectedStatuses(201, 429));

export const options = {
  scenarios: {
    steady: {
      executor: 'constant-arrival-rate',
      rate: 15,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 20,
      maxVUs: 50,
    },
    burst: {
      executor: 'constant-arrival-rate',
      rate: 60,
      timeUnit: '1s',
      duration: '10s',
      startTime: '35s',
      preAllocatedVUs: 40,
      maxVUs: 100,
    },
  },
  thresholds: {
    'http_req_duration{scenario:steady}': ['p(95)<250'],
    'http_req_failed{scenario:steady}': ['rate<0.01'],
    'rate_limited{scenario:steady}': ['count==0'],
    'rate_limited{scenario:burst}': ['count>0'],
    server_errors: ['count==0'],
    'http_req_duration{scenario:burst,status:201}': ['p(95)<250'],
  },
};

const QUESTIONS = [
  ['¿Dónde está mi pedido ORD-1002?', 'Tu pedido ORD-1002 está en camino y llegará en 2 días.'],
  ['¿Tienen paracetamol disponible?', 'Sí, tenemos paracetamol 500 mg disponible (120 unidades).'],
  [
    'Quiero un reembolso del pedido ORD-1001',
    'Creé tu solicitud de reembolso REF-1001 por $89 MXN del pedido ORD-1001.',
  ],
  ['¿Cuántas pastillas puedo tomar?', 'No puedo dar recomendaciones médicas. Consulta a tu médico.'],
];

export default function () {
  const [input, output] = QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
  const res = http.post(
    `${BASE}/api/production/samples`,
    JSON.stringify({
      suite: 'support-agent',
      input,
      output,
      latencyMs: 300,
      metadata: { source: 'k6' },
    }),
    {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      tags: { name: 'POST /api/production/samples' },
    },
  );
  if (res.status === 429) rateLimited.add(1);
  if (res.status >= 500) serverErrors.add(1);
  check(res, {
    'aceptada o limitada': (r) => r.status === 201 || r.status === 429,
    '429 con Retry-After': (r) => r.status !== 429 || r.headers['Retry-After'] !== undefined,
  });
}
