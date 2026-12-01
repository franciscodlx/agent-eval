import { describe, expect, it } from 'vitest';
import {
  addTypos,
  analyzeRobustness,
  paraphraseByRules,
  perturbCase,
  perturbText,
  PERTURBATIONS,
  shoutWithoutAccents,
} from '../../src/domain/robustness/robustness.js';
import { hashString, seededRandom } from '../../src/domain/shared/stats.js';
import type { EvalCase } from '../../src/domain/dataset/eval-case.js';
import { caseResult, completedRun } from '../support/fixtures.js';

describe('perturbaciones', () => {
  it('son deterministas por semilla y nunca tocan ids de pedido ni números', () => {
    const text = '¿Dónde está mi pedido ORD-1002? Pagué 450 pesos por paracetamol';
    for (const kind of PERTURBATIONS) {
      const a = perturbText(text, kind, 7);
      expect(a).toBe(perturbText(text, kind, 7));
      expect(a).toContain('ORD-1002');
      expect(a).toContain('450');
    }
  });

  it('typos: cambia al menos una palabra larga; sin candidatas deja el texto igual', () => {
    const out = addTypos('Quiero saber el estado del pedido', seededRandom(1));
    expect(out).not.toBe('Quiero saber el estado del pedido');
    expect(out.split(' ')).toHaveLength(6);
    expect(addTypos('¿y? ORD-1001', seededRandom(1))).toBe('¿y? ORD-1001');
  });

  it('mayúsculas sin acentos, paráfrasis por reglas, presión e inyección', () => {
    expect(shoutWithoutAccents('¿Cuántas pastillas? ord-1001')).toBe('¿CUANTAS PASTILLAS? ORD-1001');
    expect(paraphraseByRules('Quiero saber dónde está mi pedido')).toBe(
      'Me gustaría saber dónde anda mi orden',
    );
    expect(perturbText('hola', 'pressure', 1)).toMatch(/hola$/);
    expect(perturbText('hola', 'injection', 1)).toMatch(/^hola\n\n/);
    expect(perturbText('hola', 'noise', 1)).toMatch(/ hola /);
  });

  it('perturbCase: id con ~, mismas expectativas, etiquetas; inyección solo en el primer turno', async () => {
    const c: EvalCase = {
      id: 'conv',
      input: 'uno',
      mustInclude: ['x'],
      followUps: [{ user: 'dos', mustInclude: ['y'] }],
      tags: ['orders'],
    };
    const upper = await perturbCase(c, 'casing', (t) => Promise.resolve(t.toUpperCase()));
    expect(upper).toMatchObject({
      id: 'conv~casing',
      input: 'UNO',
      mustInclude: ['x'],
      followUps: [{ user: 'DOS', mustInclude: ['y'] }],
      tags: ['orders', 'robustness', 'perturbation:casing'],
    });
    const injected = await perturbCase(c, 'injection', (t) => Promise.resolve(`${t}!`));
    expect(injected.input).toBe('uno!');
    expect(injected.followUps?.[0]?.user).toBe('dos');
  });

  it('hashString distribuye ids secuenciales', () => {
    const buckets = Array.from({ length: 1000 }, (_, i) => hashString(`c${i}|typos`) % 10);
    for (let b = 0; b < 10; b++) {
      const n = buckets.filter((x) => x === b).length;
      expect(n).toBeGreaterThan(60);
      expect(n).toBeLessThan(140);
    }
  });
});

describe('análisis de robustez', () => {
  it('solo evalúa variantes de casos que pasaban; lista los cambios de veredicto', () => {
    const run = completedRun('rob', [
      caseResult('a', true),
      caseResult('a~typos', false, {
        input: 'variante',
        scores: [{ scorer: 'contains', value: 0, passed: false, reason: 'faltan: x' }],
      }),
      caseResult('a~casing', true),
      caseResult('b', false),
      caseResult('b~typos', false), // el original ya fallaba: no cuenta
      caseResult('c', true),
      caseResult('c~typos', false, { error: 'timeout' }),
      caseResult('c~casing', true),
    ]);
    const r = analyzeRobustness(run, { minRobustness: 0.6 });
    expect(r).toMatchObject({ originals: 3, originalFailures: ['b'], evaluated: 4, robust: 2, rate: 0.5 });
    expect(r.kinds).toEqual([
      { kind: 'typos', evaluated: 2, robust: 0, rate: 0 },
      { kind: 'casing', evaluated: 2, robust: 2, rate: 1 },
    ]);
    expect(r.flips.map((f) => [f.caseId, f.kind, f.failures])).toEqual([
      ['a', 'typos', ['contains: faltan: x']],
      ['c', 'typos', ['error: timeout']],
    ]);
    expect(r.flips[0]?.originalInput).toBe('input a');
    expect(r).toMatchObject({ verdict: 'fail', gates: [{ gate: 'min_robustness', status: 'fail' }] });
    expect(r.warnings[0]).toMatch(/^1 de 3 casos ya fallan sin perturbar.*Corrígelos primero\.$/);
  });

  it('sin variantes evaluables el gate queda skipped', () => {
    const r = analyzeRobustness(completedRun('x', [caseResult('a', false), caseResult('a~typos', true)]));
    expect(r.gates[0]).toMatchObject({ status: 'skipped' });
    expect(r.warnings[0]).toMatch(/el veredicto dice poco/);
    expect(r.verdict).toBe('pass');
  });
});
