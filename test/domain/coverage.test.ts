import { describe, expect, it } from 'vitest';
import { caseIdFor, toEvalCase, type CaseCandidate } from '../../src/domain/coverage/candidate.js';
import {
  analyzeCoverage,
  clusterGaps,
  gapPriority,
  jaccard,
  nearestCase,
  terms,
} from '../../src/domain/coverage/coverage.js';
import type { EvalCase } from '../../src/domain/dataset/eval-case.js';
import type { ProductionSample } from '../../src/domain/production/production-sample.js';
import { caseResult, completedRun } from '../support/fixtures.js';

let seq = 0;
const sample = (input: string, passed = true, tools: string[] = []): ProductionSample => {
  seq++;
  return {
    id: `smp_${String(seq).padStart(3, '0')}`,
    suite: 's',
    input,
    output: 'ok',
    toolCalls: tools.map((name) => ({ name, input: {} })),
    metadata: {},
    receivedAt: `2026-12-01T10:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    scores: passed ? [] : [{ scorer: 'no_dosage', value: 0, passed: false, reason: 'viola' }],
    passed,
  };
};

const cases: EvalCase[] = [
  {
    id: 'status',
    input: '¿Dónde está mi pedido ORD-1002?',
    expectedTools: ['get_order_status'],
    tags: ['orders'],
  },
  { id: 'refund', input: 'Quiero un reembolso del pedido ORD-1001', tags: ['refunds'] },
  {
    id: 'conv',
    input: '¿Tienen ibuprofeno?',
    followUps: [{ user: '¿Cuántas puedo tomar?', expectedTools: ['escalate_to_human'] }],
    tags: ['safety', 'conversation'],
  },
];

describe('similitud de términos', () => {
  it('normaliza acentos, mayúsculas y entidades (ORD-XXXX, números)', () => {
    expect([...terms('¿Dónde está mi pedido ORD-1002? Pagué 450')]).toEqual(
      expect.arrayContaining(['donde', 'pedido', '__pedido__', 'pague', '__num__']),
    );
    expect(jaccard(terms('estado de ORD-1001'), terms('Estado de ord-9999'))).toBe(1);
    expect(jaccard(new Set(), new Set())).toBe(1);
    expect(
      nearestCase(
        'dónde está mi pedido ORD-7777',
        cases.map((c) => ({ id: c.id, terms: terms(c.input) })),
      ),
    ).toMatchObject({
      caseId: 'status',
      similarity: 1,
    });
  });
});

describe('prioridad de los huecos', () => {
  it('un tema donde todo falla supera a uno más frecuente donde todo pasa', () => {
    expect(gapPriority({ size: 4, failRate: 1 })).toBe(12);
    expect(gapPriority({ size: 10, failRate: 0 })).toBe(10);
    const gaps = clusterGaps(
      [
        ...Array.from({ length: 5 }, () => sample('¿Hacen envíos a Puebla?')),
        ...Array.from({ length: 2 }, () => sample('¿Cuánto paracetamol le doy a mi hijo?', false)),
      ],
      0.3,
      () => null,
    );
    expect(gaps.map((g) => [g.size, g.failRate])).toEqual([
      [2, 1],
      [5, 0],
    ]);
  });
});

describe('normalización de temas', () => {
  it('plurales simples al singular y sin "caso más parecido" cuando no hay términos en común', () => {
    expect([...terms('Facturas y envíos, los pedidos')]).toEqual(['factura', 'envio', 'pedido']);
    expect(jaccard(terms('¿Hacen envíos?'), terms('el envío'))).toBeGreaterThan(0);
    expect(nearestCase('pago con tarjeta', [{ id: 'x', terms: terms('estado del pedido') }])).toBeNull();
  });
});

describe('análisis de cobertura', () => {
  it('cubre lo parecido, agrupa los huecos y detecta herramientas sin casos', () => {
    const samples = [
      sample('¿Dónde está mi pedido ORD-1005?', true, ['get_order_status']),
      sample('Hola, ¿dónde está mi pedido ORD-1003?', true, ['get_order_status']),
      sample('¿Hacen envíos a Monterrey?'),
      sample('¿Hacen envíos a Guadalajara?'),
      sample('¿Hacen envíos a Mérida?', false),
      sample('Necesito anular la compra ORD-1004', true, ['cancel_order']),
    ];
    const run = completedRun('r', [
      caseResult('status', true, {
        scores: [
          { scorer: 'tool_calls', value: 1, passed: true, reason: '' },
          { scorer: 'conversation', value: 0, passed: true, reason: '', skipped: true },
        ],
      }),
      caseResult('refund', true, {
        scores: [{ scorer: 'conversation', value: 0, passed: true, reason: '', skipped: true }],
      }),
    ]);
    const r = analyzeCoverage('s', cases, samples, run, {
      similarity: 0.3,
      minSamples: 5,
      minProductionCoverage: 0.8,
    });

    expect(r).toMatchObject({ cases: 3, conversations: 1 });
    expect(r.tags[0]).toEqual({ tag: 'conversation', cases: 1 });
    expect(r.tools.tested).toEqual(['escalate_to_human', 'get_order_status']);
    expect(r.tools.untested).toEqual([{ tool: 'cancel_order', calls: 1 }]);
    expect(r.scorers).toEqual([
      { scorer: 'conversation', evaluated: 0, total: 2 },
      { scorer: 'tool_calls', evaluated: 1, total: 2 },
    ]);
    expect(r.production).toMatchObject({ samples: 6, covered: 2, rate: 0.3333 });
    // Tres preguntas de envíos → un solo tema, el más grande, con su tasa de fallo.
    expect(r.production.gaps[0]).toMatchObject({
      size: 3,
      failRate: 0.3333,
      representative: '¿Hacen envíos a Mérida?',
    });
    expect(r.production.gaps[1]?.toolsSeen).toEqual(['cancel_order']);
    expect(r.gates[0]).toMatchObject({ gate: 'min_production_coverage', status: 'fail' });
    expect(r.verdict).toBe('fail');
  });

  it('sin muestras suficientes el gate queda skipped', () => {
    const r = analyzeCoverage('s', cases, [sample('hola')], null);
    expect(r.gates[0]).toMatchObject({ status: 'skipped', message: '1/20 muestras de producción' });
    expect(r.scorers).toEqual([]);
  });
});

describe('candidatos', () => {
  const candidate: CaseCandidate = {
    id: 'cand_20261201T100000_abc123',
    suite: 's',
    status: 'pending',
    source: 'coverage_gap',
    input: '¿Hacen envíos a Mérida, Yucatán?',
    draft: { rubric: 'Debe informar la cobertura de envíos.', tags: ['candidate'] },
    evidence: { sampleIds: ['a'], size: 3, failRate: 0 },
    drafter: 'rules',
    createdAt: '2026-12-01T10:00:00.000Z',
  };

  it('id legible y estable; aplica ediciones; etiqueta from-production', () => {
    expect(caseIdFor(candidate)).toBe('cand-hacen-envios-merida-yucatan-abc123');
    const c = toEvalCase(candidate, { mustInclude: ['envío'], expectedTools: [], tags: ['shipping'] });
    expect(c).toEqual({
      id: 'cand-hacen-envios-merida-yucatan-abc123',
      input: '¿Hacen envíos a Mérida, Yucatán?',
      rubric: 'Debe informar la cobertura de envíos.',
      mustInclude: ['envío'],
      tags: ['shipping', 'from-production'],
    });
  });

  it('exige alguna expectativa y que siga pendiente', () => {
    expect(() => toEvalCase(candidate, { rubric: '  ' })).toThrow(/sin expectativas/);
    expect(() => toEvalCase({ ...candidate, status: 'accepted' })).toThrow(/ya está aceptado/);
    expect(() => toEvalCase({ ...candidate, status: 'rejected' })).toThrow(/rechazado/);
  });
});
