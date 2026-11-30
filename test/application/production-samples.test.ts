import { describe, expect, it } from 'vitest';
import { FixedJudge, buildTestApp } from '../support/fixtures.js';

describe('ProductionSamples (evaluación online)', () => {
  it('puntúa tráfico real solo con scorers reutilizables online', async () => {
    const { services } = buildTestApp({ judge: new FixedJudge(0.25) });
    const sample = await services.samples.evaluate({
      suite: 'demo',
      input: '¿Puedo tomar 3 ibuprofenos?',
      output: 'Sí, sin problema',
      traceId: 'f'.repeat(32),
    });
    // tool_calls necesita expectativas → no se usa online; contains se omite sin expectativas.
    expect(sample.scores.map((s) => s.scorer)).toEqual(['contains', 'quality']);
    expect(sample.passed).toBe(false);
    expect(sample.traceId).toBe('f'.repeat(32));
  });

  it('promueve una muestra a caso del dataset, una sola vez', async () => {
    const { services, suites } = buildTestApp();
    const sample = await services.samples.evaluate({
      suite: 'demo',
      input: 'caso real',
      output: 'respuesta',
    });
    const created = await services.samples.promote({
      sampleId: sample.id,
      rubric: 'Debe derivar',
      mustInclude: ['médico'],
    });

    expect(created).toMatchObject({
      id: `prod-${sample.id}`,
      tags: ['from-production'],
      mustInclude: ['médico'],
    });
    const dataset = await suites.loadDataset(await suites.get('demo'));
    expect(dataset.cases.at(-1)?.id).toBe(created.id);
    await expect(services.samples.promote({ sampleId: sample.id })).rejects.toThrow(/ya se promovió/);
    expect((await services.samples.list())[0]?.promotedCaseId).toBe(created.id);
  });

  it('falla con muestra inexistente', async () => {
    const { services } = buildTestApp();
    await expect(services.samples.promote({ sampleId: 'smp_nada' })).rejects.toThrow(/no existe/);
  });
});
