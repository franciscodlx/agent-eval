// Dashboard sin frameworks: consume la API REST y construye el DOM con textContent (sin innerHTML
// con datos), porque inputs y outputs de agentes son contenido no confiable.

const state = { config: { mode: '…', traceUiUrl: null }, runs: [], suites: [], polling: null };

const api = async (path, init) => {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...init });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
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
      const start = (variant) => async (event) => {
        // currentTarget es null tras el primer await: se captura antes.
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const { runId } = await api(`/api/suites/${encodeURIComponent(suite.name)}/runs`, {
            method: 'POST',
            body: JSON.stringify(variant ? { variant } : {}),
          });
          document.getElementById('runs-status').textContent = `Corrida ${runId} iniciada…`;
          await refresh();
        } catch (error) {
          alert(error.message);
        } finally {
          button.disabled = false;
        }
      };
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
          h('button', { class: 'button', type: 'button', onclick: start() }, 'Ejecutar'),
          suite.agent.type === 'support-demo'
            ? h(
                'button',
                { class: 'button ghost', type: 'button', onclick: start('regressed') },
                'Ejecutar variante "regressed"',
              )
            : null,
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
        await api(`/api/runs/${id}/baseline`, { method: 'POST' });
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
        ['p50', `${s.latencyP50Ms} ms`],
        ['p95', `${s.latencyP95Ms} ms`],
        ['Costo agente', usd(s.totalCostUsd)],
        ['Tokens', s.totalTokens.toLocaleString('es-MX')],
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
          badge(r.error ? 'error' : r.passed ? 'pass' : 'fail', r.passed ? 'pass' : 'fail'),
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
            h(
              'p',
              { class: 'mono muted' },
              `tools: ${(r.output?.toolCalls ?? []).map((t) => t.name).join(', ') || 'ninguna'}`,
            ),
          ),
          `${r.latencyMs} ms`,
          traceLink(r.traceId),
        ];
      }),
    ),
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
        h('td', {}, badge(s.passed ? 'ok' : 'revisar', s.passed ? 'pass' : 'fail')),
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

async function refresh() {
  [state.suites, state.runs] = await Promise.all([api('/api/suites'), api('/api/runs?limit=50')]);
  renderSuites();
  renderRuns();
  await renderSamples();
  const running = state.runs.some((r) => r.status === 'running');
  document.getElementById('runs-status').textContent = running ? 'Hay corridas en curso… (actualizando)' : '';
  clearTimeout(state.polling);
  if (running) state.polling = setTimeout(refresh, 2000);
}

async function init() {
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
