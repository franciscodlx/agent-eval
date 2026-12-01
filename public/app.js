// Dashboard sin frameworks: consume la API REST y construye el DOM con textContent (sin innerHTML
// con datos), porque inputs y outputs de agentes son contenido no confiable.

const state = { config: { mode: '…', traceUiUrl: null }, runs: [], suites: [], polling: null };

const api = async (path, init) => {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
    error.code = body.error;
    throw error;
  }
  return body;
};

/** Crea un elemento: h('td', { class: 'num' }, 'texto', otroNodo). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat())
    if (c !== null && c !== undefined) el.append(c instanceof Node ? c : String(c));
  return el;
}

const pct = (n) => (typeof n === 'number' ? `${(n * 100).toFixed(1)}%` : '—');
const usd = (n) => (typeof n === 'number' ? `$${n.toFixed(4)}` : '—');
const date = (iso) => new Date(iso).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'medium' });
const badge = (text, cls) => h('span', { class: `badge ${cls}` }, text);
const traceLink = (traceId) =>
  state.config.traceUiUrl && traceId
    ? h(
        'a',
        {
          href: `${state.config.traceUiUrl}/trace/${traceId}`,
          target: '_blank',
          rel: 'noopener',
          class: 'mono',
        },
        `${traceId.slice(0, 8)} ↗`,
      )
    : h('span', { class: 'mono muted' }, traceId ? traceId.slice(0, 8) : '—');

function statusBadge(run) {
  if (run.status === 'running') return badge('en curso', 'warn');
  if (run.status === 'failed') return badge('error', 'fail');
  return badge('completada', 'pass');
}

/** Sparkline SVG del pass rate (de más antigua a más reciente). */
function trend(values) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 30');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'trend');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Tendencia de pass rate: ${values.map((v) => pct(v)).join(', ')}`);
  if (values.length < 2) return svg;
  const step = 100 / (values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(28 - v * 26).toFixed(1)}`).join(' ');
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', pts);
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', 'currentColor');
  line.setAttribute('stroke-width', '1.5');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  return svg;
}

const SERIES_COLORS = 5;

/**
 * Gráfico de líneas SVG en [0,1] (scores y pass rates). Cada serie usa un color de la paleta
 * CSS (--series-N) y se acompaña de una leyenda con el último valor: el color nunca es el único
 * canal de información.
 */
function lineChart(series, { threshold, label }) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 100 40');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const y = (v) => (38 - v * 36).toFixed(2);
  const path = (attrs) => {
    const el = document.createElementNS(ns, 'polyline');
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    el.setAttribute('fill', 'none');
    el.setAttribute('vector-effect', 'non-scaling-stroke');
    return el;
  };
  if (typeof threshold === 'number') {
    svg.append(path({ points: `0,${y(threshold)} 100,${y(threshold)}`, class: 'threshold' }));
  }
  series.forEach((s, i) => {
    if (s.values.length === 0) return;
    const step = s.values.length > 1 ? 100 / (s.values.length - 1) : 0;
    const pts = s.values.map((v, j) => `${(j * step).toFixed(2)},${y(v)}`).join(' ');
    svg.append(path({ points: pts, class: `line series-${(i % SERIES_COLORS) + 1}` }));
  });
  const legend = h(
    'ul',
    { class: 'legend' },
    ...series.map((s, i) =>
      h(
        'li',
        {},
        h('span', { class: `swatch series-${(i % SERIES_COLORS) + 1}`, 'aria-hidden': 'true' }),
        `${s.label} `,
        h('b', {}, s.format ? s.format(s.values.at(-1)) : (s.values.at(-1)?.toFixed(3) ?? '—')),
      ),
    ),
    typeof threshold === 'number'
      ? h(
          'li',
          { class: 'muted' },
          h('span', { class: 'swatch threshold', 'aria-hidden': 'true' }),
          `umbral ${pct(threshold)}`,
        )
      : null,
  );
  return h('figure', { class: 'chart-wrap' }, svg, legend);
}

async function openTrends(suiteName) {
  const points = await api(
    `/api/suites/${encodeURIComponent(suiteName)}/trends?mode=${state.config.mode}&limit=30`,
  );
  document.getElementById('run-dialog-title').textContent =
    `Tendencias · ${suiteName} (${state.config.mode})`;
  const scorers = [...new Set(points.flatMap((p) => Object.keys(p.scorers)))].sort();
  document.getElementById('run-detail').replaceChildren(
    points.length < 2
      ? h('p', { class: 'muted' }, 'Hacen falta al menos 2 corridas completadas en este modo.')
      : h(
          'div',
          {},
          h('h3', {}, 'Pass rate'),
          lineChart([{ label: 'pass rate', values: points.map((p) => p.passRate), format: pct }], {
            threshold: state.suites.find((x) => x.suite.name === suiteName)?.suite.gates.minPassRate,
            label: `Pass rate por corrida: ${points.map((p) => pct(p.passRate)).join(', ')}`,
          }),
          h('h3', {}, 'Score medio por scorer'),
          lineChart(
            scorers.map((name) => ({ label: name, values: points.map((p) => p.scorers[name] ?? 0) })),
            { label: `Score medio por scorer en ${points.length} corridas` },
          ),
        ),
    h('h3', {}, 'Corridas'),
    table(
      ['Corrida', 'Agente', 'Commit', 'Pass rate', 'Flaky', 'p95'],
      [...points]
        .reverse()
        .map((p) => [
          h('code', {}, p.runId),
          h('span', { class: 'mono' }, p.agent),
          p.gitSha?.slice(0, 8) ?? '—',
          pct(p.passRate),
          p.flaky,
          `${p.latencyP95Ms} ms`,
        ]),
    ),
  );
  document.getElementById('run-dialog').showModal();
}

const HEALTH_BADGE = {
  ok: ['OK', 'pass'],
  alert: ['ALERTA', 'fail'],
  insufficient_data: ['datos insuficientes', 'skipped'],
};

async function renderHealth() {
  const health = await api('/api/production/health');
  document.getElementById('health').replaceChildren(
    ...health.map((hl) => {
      const [text, cls] = HEALTH_BADGE[hl.status];
      const minPassRate = hl.checks.find((c) => c.gate === 'min_pass_rate')?.limit;
      return h(
        'article',
        { class: `card health-${hl.status}` },
        h('h3', {}, hl.suite, ' ', badge(text, cls)),
        h(
          'p',
          { class: 'muted' },
          `Ventana actual: ${hl.current.n} muestras · pass rate ${pct(hl.current.passRate)}`,
          hl.previous ? ` · anterior ${pct(hl.previous.passRate)}` : ' · sin ventana anterior',
        ),
        hl.series.length > 1
          ? lineChart([{ label: 'pass rate móvil', values: hl.series.map((p) => p.passRate), format: pct }], {
              threshold: minPassRate,
              label: `Pass rate móvil en producción, último ${pct(hl.series.at(-1).passRate)}`,
            })
          : null,
        h(
          'ul',
          { class: 'checks' },
          ...hl.checks.map((c) =>
            h('li', {}, badge(c.status, c.status), ' ', h('code', {}, c.gate), ' ', c.message),
          ),
        ),
      );
    }),
  );
}

function renderSuites() {
  const root = document.getElementById('suites');
  root.replaceChildren(
    ...state.suites.map(({ suite, caseCount, baselines }) => {
      const history = state.runs
        .filter((r) => r.suite === suite.name && r.summary && r.context.mode === state.config.mode)
        .slice(0, 20)
        .reverse()
        .map((r) => r.summary.passRate);
      const baselineId = baselines[state.config.mode];
      const start = (body) => async (event) => {
        // currentTarget es null tras el primer await: se captura antes.
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const { runId } = await api(`/api/suites/${encodeURIComponent(suite.name)}/runs`, {
            method: 'POST',
            body: JSON.stringify(body ?? {}),
          });
          document.getElementById('runs-status').textContent = `Corrida ${runId} iniciada…`;
          await refresh();
        } catch (error) {
          alert(error.message);
        } finally {
          button.disabled = false;
        }
      };
      const calibrate = async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = 'Calibrando…';
        try {
          openCalibration(
            await api(`/api/suites/${encodeURIComponent(suite.name)}/calibration`, { method: 'POST' }),
          );
        } catch (error) {
          alert(error.message);
        } finally {
          button.disabled = false;
          button.textContent = 'Calibrar juez';
        }
      };
      const demo = suite.agent.type === 'support-demo';
      const action = (label, onclick, ghost = true) =>
        h('button', { class: ghost ? 'button ghost' : 'button', type: 'button', onclick }, label);
      return h(
        'article',
        { class: 'card' },
        h('h3', {}, suite.name),
        h('p', { class: 'muted' }, suite.description ?? ''),
        h(
          'p',
          { class: 'muted' },
          `${caseCount} casos · ${suite.scorers.length} scorers · baseline ${baselineId ?? 'ninguno'}`,
        ),
        trend(history),
        h(
          'div',
          { class: 'actions' },
          action('Ejecutar', start(), false),
          action('Ejecutar ×3 (estabilidad)', start({ trials: 3 })),
          demo ? action('Variante "regressed"', start({ variant: 'regressed' })) : null,
          demo ? action('Variante "flaky" ×3', start({ variant: 'flaky', trials: 3 })) : null,
          demo ? action('Variante "sloppy"', start({ variant: 'sloppy' })) : null,
          suite.calibration ? action('Calibrar juez', calibrate) : null,
          action('Tendencias', () => openTrends(suite.name)),
        ),
      );
    }),
  );
}

function renderRuns() {
  const tbody = document.getElementById('runs');
  if (state.runs.length === 0) {
    tbody.replaceChildren(
      h('tr', {}, h('td', { colspan: 9, class: 'muted' }, 'Aún no hay corridas. Ejecuta una suite.')),
    );
    return;
  }
  tbody.replaceChildren(
    ...state.runs.map((r) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono' }, r.id),
        h('td', {}, r.suite),
        h('td', { class: 'mono' }, r.context.agent, r.context.agentModel ? ` · ${r.context.agentModel}` : ''),
        h('td', {}, statusBadge(r), ' ', badge(r.context.mode, 'skipped')),
        h(
          'td',
          { class: `num ${r.summary ? (r.summary.passRate >= 0.85 ? 'pass' : 'fail') : ''}` },
          pct(r.summary?.passRate),
          r.summary?.flaky ? h('div', { class: 'warn' }, `${r.summary.flaky} flaky`) : null,
        ),
        h('td', { class: 'num' }, r.summary ? `${r.summary.latencyP95Ms} ms` : '—'),
        h('td', { class: 'num' }, usd(r.summary?.totalCostUsd)),
        h('td', { class: 'mono' }, r.context.gitSha?.slice(0, 8) ?? '—'),
        h(
          'td',
          {},
          r.status === 'completed'
            ? h('button', { class: 'button ghost', type: 'button', onclick: () => openRun(r.id) }, 'Detalle')
            : '',
        ),
      ),
    ),
  );
}

async function openRun(id) {
  const [run, report] = await Promise.all([api(`/api/runs/${id}`), api(`/api/runs/${id}/compare`)]);
  const s = run.summary;
  document.getElementById('run-dialog-title').textContent = `${run.suite} · ${run.id}`;
  const promote = h(
    'button',
    {
      class: 'button',
      type: 'button',
      onclick: async () => {
        try {
          await api(`/api/runs/${id}/baseline`, { method: 'POST', body: '{}' });
        } catch (error) {
          // Una corrida con regresión solo se promueve con confirmación explícita (bajar la vara).
          if (error.code !== 'baseline_regression') throw error;
          if (!window.confirm(`${error.message}\n\n¿Promoverla de todos modos?`)) return;
          await api(`/api/runs/${id}/baseline`, { method: 'POST', body: JSON.stringify({ force: true }) });
        }
        promote.textContent = 'Es el baseline ✓';
        promote.disabled = true;
        await refresh();
      },
    },
    'Promover a baseline',
  );

  const detail = document.getElementById('run-detail');
  detail.replaceChildren(
    h(
      'p',
      {},
      badge(report.verdict === 'pass' ? 'PASS' : 'REGRESIÓN', report.verdict),
      ' vs baseline ',
      h('code', {}, report.baselineRunId ?? 'ninguno'),
      ' ',
      promote,
    ),
    h(
      'div',
      { class: 'stats' },
      ...[
        ['Pass rate', pct(s.passRate)],
        ['Casos', `${s.passed}/${s.total}`],
        ['Repeticiones', String(s.trials ?? 1)],
        ['Flaky', String(s.flaky ?? 0)],
        ['p50', `${s.latencyP50Ms} ms`],
        ['p95', `${s.latencyP95Ms} ms`],
        ['Costo agente', usd(s.totalCostUsd)],
        ['Tokens', s.totalTokens.toLocaleString('es-MX')],
        ['Pasos/ejecución', typeof s.avgToolCalls === 'number' ? s.avgToolCalls.toFixed(2) : '—'],
        ['Pasos repetidos', String(s.redundantToolCalls ?? '—')],
      ].map(([k, v]) => h('div', { class: 'stat' }, h('span', { class: 'muted' }, k), h('b', {}, v))),
    ),
    h('h3', {}, 'Gates'),
    table(
      ['Estado', 'Gate', 'Resultado'],
      report.gates.map((g) => [badge(g.status, g.status), h('code', {}, g.gate), g.message]),
    ),
    ...report.warnings.map((w) => h('p', { class: 'warn' }, `⚠ ${w}`)),
    h('h3', {}, 'Scorers'),
    table(
      ['Scorer', 'Media', 'Aprobados', 'Evaluados'],
      s.scorers.map((x) => [h('code', {}, x.scorer), x.mean.toFixed(3), pct(x.passRate), x.evaluated]),
    ),
    h('h3', {}, 'Casos'),
    table(
      ['Caso', 'Resultado', 'Scores', 'Respuesta del agente', 'Latencia', 'Traza'],
      run.results.map((r) => {
        const diff = report.caseDiffs.find((d) => d.caseId === r.caseId);
        return [
          h(
            'span',
            {},
            h('code', {}, r.caseId),
            diff ? h('div', { class: diff.change === 'new_failure' ? 'fail' : 'muted' }, diff.change) : null,
          ),
          caseBadge(r),
          h(
            'div',
            {},
            r.error ? h('div', { class: 'fail' }, r.error) : null,
            ...r.scores
              .filter((x) => !x.skipped)
              .map((x) =>
                h(
                  'div',
                  {},
                  h('span', { class: x.passed ? 'pass' : 'fail' }, `${x.scorer} ${x.value.toFixed(2)}`),
                  ' ',
                  h('span', { class: 'reason' }, x.reason),
                ),
              ),
          ),
          h(
            'details',
            {},
            h(
              'summary',
              {},
              (r.output?.text ?? '—').slice(0, 60) + ((r.output?.text?.length ?? 0) > 60 ? '…' : ''),
            ),
            h('p', {}, h('b', {}, 'Input: '), r.input),
            h('p', {}, r.output?.text ?? ''),
            trajectoryList(r.output?.toolCalls ?? []),
          ),
          `${r.latencyMs} ms`,
          traceLink(r.traceId),
        ];
      }),
    ),
  );
  document.getElementById('run-dialog').showModal();
}

/** Trayectoria del agente: cada llamada con sus argumentos, en orden. */
function trajectoryList(calls) {
  if (calls.length === 0) return h('p', { class: 'muted' }, 'Sin llamadas a herramientas.');
  return h(
    'ol',
    { class: 'trajectory', 'aria-label': 'Trayectoria de herramientas' },
    ...calls.map((c) =>
      h('li', {}, h('code', {}, c.name), ' ', h('span', { class: 'mono muted' }, JSON.stringify(c.input))),
    ),
  );
}

/** Con repeticiones muestra cuántas aprobaron; flaky = resultados mixtos. */
function caseBadge(r) {
  const attempts = r.attempts ?? [r];
  const ok = attempts.filter((a) => a.passed).length;
  const label = r.error ? 'error' : r.passed ? 'pass' : ok > 0 ? 'flaky' : 'fail';
  return h(
    'span',
    {},
    badge(label, r.passed ? 'pass' : ok > 0 ? 'skipped' : 'fail'),
    attempts.length > 1 ? h('div', { class: 'muted' }, `${ok}/${attempts.length} repeticiones`) : null,
  );
}

function openCalibration(report) {
  const num = (n) => (typeof n === 'number' ? n.toFixed(2) : '—');
  const label = (pass) => (pass ? 'aprueba' : 'reprueba');
  document.getElementById('run-dialog-title').textContent =
    `Calibración del juez · ${report.suite} · ${report.judgeModel}`;
  document.getElementById('run-detail').replaceChildren(
    h(
      'p',
      {},
      badge(report.verdict === 'pass' ? 'CALIBRADO' : 'NO CALIBRADO', report.verdict),
      ` ${report.examples} ejemplos etiquetados por humanos · modo ${report.mode}`,
    ),
    ...report.warnings.map((w) => h('p', { class: 'warn' }, `⚠ ${w}`)),
    ...report.scorers.flatMap((sc) => {
      const m = sc.metrics;
      return [
        h('h3', {}, 'Scorer ', h('code', {}, sc.scorer)),
        h(
          'div',
          { class: 'stats' },
          ...[
            ['Acuerdo', pct(m.agreement)],
            ['Kappa', num(m.kappa)],
            ['Falsos aprobados', pct(m.falsePassRate)],
            ['Falsos reprobados', pct(m.falseFailRate)],
          ].map(([k, v]) => h('div', { class: 'stat' }, h('span', { class: 'muted' }, k), h('b', {}, v))),
        ),
        table(
          ['Humano ↓ · Juez →', 'Aprueba', 'Reprueba'],
          [
            [h('b', {}, 'Aprueba'), m.truePass, m.falseFail],
            [h('b', {}, 'Reprueba'), m.falsePass, m.trueFail],
          ],
        ),
        table(
          ['Estado', 'Gate', 'Resultado'],
          sc.gates.map((g) => [badge(g.status, g.status), h('code', {}, g.gate), g.message]),
        ),
        h('h4', {}, `Desacuerdos (${sc.disagreements.length})`),
        sc.disagreements.length === 0
          ? h('p', { class: 'muted' }, 'El juez coincide con todas las etiquetas humanas.')
          : table(
              ['Ejemplo', 'Humano', 'Juez', 'Razón del juez', 'Nota humana'],
              sc.disagreements.map((d) => [
                h('code', {}, d.exampleId),
                label(d.humanPass),
                `${label(d.judgePass)} (${d.judgeScore.toFixed(2)})`,
                h('span', { class: 'reason' }, d.reason),
                d.note ?? '',
              ]),
            ),
      ];
    }),
  );
  document.getElementById('run-dialog').showModal();
}

function table(headers, rows) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ...headers.map((x) => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((c) => h('td', {}, c))))),
    ),
  );
}

async function renderSamples() {
  const samples = await api('/api/production/samples?limit=50');
  const tbody = document.getElementById('samples');
  if (samples.length === 0) {
    tbody.replaceChildren(
      h(
        'tr',
        {},
        h(
          'td',
          { colspan: 6, class: 'muted' },
          'Sin muestras. Envía tráfico real con POST /api/production/samples (ver README).',
        ),
      ),
    );
    return;
  }
  tbody.replaceChildren(
    ...samples.map((s) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono' }, date(s.receivedAt)),
        h('td', { class: 'clip', title: s.input }, s.input),
        h('td', { class: 'clip', title: s.output }, s.output),
        h(
          'td',
          {},
          ...s.scores
            .filter((x) => !x.skipped)
            .map((x) =>
              h(
                'div',
                { title: x.reason, class: x.passed ? 'pass' : 'fail' },
                `${x.scorer} ${x.value.toFixed(2)}`,
              ),
            ),
        ),
        h(
          'td',
          {},
          badge(s.passed ? 'ok' : 'revisar', s.passed ? 'pass' : 'fail'),
          s.review
            ? h(
                'div',
                { class: 'muted', title: s.review.note ?? '' },
                `humano: ${s.review.verdict === 'pass' ? '✔' : '✖'} (${s.review.reviewer})`,
              )
            : null,
        ),
        h(
          'td',
          {},
          s.promotedCaseId
            ? h('code', {}, s.promotedCaseId)
            : h(
                'button',
                {
                  class: 'button ghost',
                  type: 'button',
                  onclick: async () => {
                    const rubric = prompt(
                      'Criterio que debe cumplir este caso (rúbrica):',
                      'Debe responder según las políticas de la tienda.',
                    );
                    if (rubric === null) return;
                    await api(`/api/production/samples/${s.id}/promote`, {
                      method: 'POST',
                      body: JSON.stringify({ rubric }),
                    });
                    await refresh();
                  },
                },
                'Promover a dataset',
              ),
        ),
      ),
    ),
  );
}

const REASON = {
  auto_fail: ['reprobada', 'fail'],
  borderline: ['dudosa', 'warn'],
  audit: ['auditoría', 'skipped'],
  manual: ['manual', 'skipped'],
};
const REVIEWER_KEY = 'agent-evals.reviewer';

/** Preferencia por visitante: si el almacenamiento no está disponible, simplemente no se recuerda. */
const storage = {
  get: (k) => {
    try {
      return localStorage.getItem(k) ?? '';
    } catch {
      return '';
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* sin persistencia */
    }
  },
};

const scoreList = (scores) =>
  h(
    'ul',
    { class: 'scores' },
    ...scores
      .filter((x) => !x.skipped)
      .map((x) =>
        h(
          'li',
          { title: x.reason, class: x.passed ? 'pass' : 'fail' },
          `${x.passed ? '✔' : '✖'} ${x.scorer} ${x.value.toFixed(2)}`,
        ),
      ),
  );

function reviewItem(suiteName, { sample, reason }) {
  const [label, cls] = REASON[reason];
  const noteId = `note-${sample.id}`;
  const submit = (verdict) => async (event) => {
    const reviewer = document.getElementById('reviewer');
    if (!reviewer.reportValidity()) return;
    const form = event.currentTarget.closest('article');
    for (const b of form.querySelectorAll('button')) b.disabled = true;
    try {
      await api(`/api/production/samples/${encodeURIComponent(sample.id)}/review`, {
        method: 'POST',
        body: JSON.stringify({
          verdict,
          reviewer: reviewer.value,
          ...(form.querySelector('textarea').value.trim() && { note: form.querySelector('textarea').value }),
        }),
      });
      document.getElementById('review-status').textContent =
        `${sample.id} etiquetada ${verdict === 'pass' ? 'correcta' : 'incorrecta'}` +
        ((verdict === 'pass') === sample.passed ? '' : ' · discrepa del veredicto automático');
      await Promise.all([renderReview(), renderSamples()]);
    } catch (error) {
      alert(error.message);
      for (const b of form.querySelectorAll('button')) b.disabled = false;
    }
  };
  return h(
    'article',
    { class: 'card review-item', 'aria-label': `Muestra ${sample.id}` },
    h(
      'header',
      { class: 'review-head' },
      badge(label, cls),
      ' ',
      h('code', {}, sample.id),
      h('span', { class: 'muted' }, ` · ${date(sample.receivedAt)} · ${suiteName}`),
      ' ',
      traceLink(sample.traceId),
    ),
    h('p', { class: 'qa-label' }, 'Pregunta'),
    h('p', { class: 'qa' }, sample.input),
    h('p', { class: 'qa-label' }, 'Respuesta del agente'),
    h('p', { class: 'qa' }, sample.output),
    scoreList(sample.scores),
    h('label', { for: noteId, class: 'qa-label' }, 'Nota (opcional): por qué'),
    h('textarea', { id: noteId, rows: 2, maxlength: 2000 }),
    h(
      'div',
      { class: 'actions' },
      h('button', { class: 'button', type: 'button', onclick: submit('pass') }, '✔ Correcta'),
      h('button', { class: 'button danger', type: 'button', onclick: submit('fail') }, '✖ Incorrecta'),
    ),
  );
}

function reviewStatsCard(stats) {
  const a = stats.agreement;
  const e = stats.escape;
  const gate = stats.gates[0];
  const exportToCalibration = async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const r = await api(`/api/suites/${encodeURIComponent(stats.suite)}/review/export`, { method: 'POST' });
      document.getElementById('review-status').textContent =
        `${r.added} ejemplo(s) agregados al set de calibración de ${r.suite} (${r.alreadyExported} ya estaban). ` +
        'Usa "Calibrar juez" para medirlo.';
    } catch (error) {
      alert(error.message);
    } finally {
      button.disabled = false;
    }
  };
  return h(
    'article',
    { class: 'card' },
    h('h3', {}, stats.suite, ' ', badge(gate.status, gate.status)),
    h(
      'dl',
      { class: 'kv' },
      h('dt', {}, 'Revisadas / pendientes'),
      h('dd', {}, `${stats.reviewed} / ${stats.pending}`),
      h('dt', {}, 'Acuerdo humano-automático'),
      h('dd', {}, `${pct(a.n ? a.agreement : null)} · kappa ${a.kappa?.toFixed(2) ?? '—'}`),
      h('dt', {}, 'Falsos aprobados / reprobados'),
      h('dd', {}, `${a.falsePass} / ${a.falseFail}`),
      h('dt', {}, 'Fugas (auditoría)'),
      h(
        'dd',
        {},
        `${e.escaped}/${e.n} = ${pct(e.rate)}`,
        e.interval
          ? h('span', { class: 'muted' }, ` IC95% ${pct(e.interval.low)}–${pct(e.interval.high)}`)
          : null,
      ),
    ),
    h('p', { class: 'muted' }, h('code', {}, gate.gate), ' ', gate.message),
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        {
          class: 'button ghost',
          type: 'button',
          onclick: exportToCalibration,
          disabled: stats.reviewed === 0,
        },
        'Exportar a calibración',
      ),
    ),
  );
}

async function renderReview() {
  const suites = state.suites.map((o) => o.suite.name);
  const data = await Promise.all(
    suites.map(async (name) => {
      const base = `/api/suites/${encodeURIComponent(name)}/review`;
      const reason = document.getElementById('review-reason').value;
      const [stats, queue] = await Promise.all([
        api(`${base}/stats`),
        api(`${base}/queue?limit=6${reason ? `&reason=${reason}` : ''}`),
      ]);
      return { name, stats, queue };
    }),
  );
  document
    .getElementById('review')
    .replaceChildren(
      ...data.map(({ name, stats, queue }) =>
        h(
          'div',
          { class: 'review-suite' },
          reviewStatsCard(stats),
          queue.length === 0
            ? h('p', { class: 'muted' }, 'Cola vacía: no hay muestras pendientes de revisión.')
            : h('div', { class: 'review-queue' }, ...queue.map((item) => reviewItem(name, item))),
        ),
      ),
    );
}

async function refresh() {
  [state.suites, state.runs] = await Promise.all([api('/api/suites'), api('/api/runs?limit=50')]);
  renderSuites();
  renderRuns();
  await Promise.all([renderHealth(), renderReview(), renderSamples()]);
  const running = state.runs.some((r) => r.status === 'running');
  document.getElementById('runs-status').textContent = running ? 'Hay corridas en curso… (actualizando)' : '';
  clearTimeout(state.polling);
  if (running) state.polling = setTimeout(refresh, 2000);
}

async function init() {
  const reviewer = document.getElementById('reviewer');
  reviewer.value = storage.get(REVIEWER_KEY);
  reviewer.addEventListener('change', () => storage.set(REVIEWER_KEY, reviewer.value.trim()));
  document.getElementById('review-reason').addEventListener('change', () => renderReview());
  state.config = await api('/api/config');
  const mode = document.getElementById('mode');
  mode.textContent = `modo ${state.config.mode}`;
  mode.classList.add(state.config.mode === 'live' ? 'pass' : 'warn');
  if (state.config.traceUiUrl) {
    const link = document.getElementById('trace-ui');
    link.href = state.config.traceUiUrl;
    link.hidden = false;
  }
  await refresh();
}

init().catch((error) => {
  document.querySelector('main').prepend(h('p', { class: 'fail' }, `No se pudo cargar: ${error.message}`));
});
