import type { Judge, JudgeRequest, JudgeVerdict } from '../../application/ports/judge.js';

const STOPWORDS = new Set(
  'para pero como este esta estos estas sobre desde hasta donde cuando porque tiene tienen puedes puede usted ustedes'.split(
    ' ',
  ),
);

const terms = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .split(/[^\p{L}\p{N}-]+/u)
      .filter((w) => w.length > 3 && !STOPWORDS.has(w)),
  );

/**
 * Sustituto offline del juez (sin API key): recall de términos de la respuesta de referencia.
 * No pretende medir calidad real; mantiene el pipeline ejecutable y determinista en CI sin secretos.
 */
export class HeuristicJudge implements Judge {
  readonly model = 'heuristic-offline';

  evaluate(request: JudgeRequest): Promise<JudgeVerdict> {
    if (request.expected === undefined) {
      return Promise.resolve({
        score: 0.75,
        reasoning: '[offline] sin referencia: puntuación neutral',
        costUsd: 0,
      });
    }
    const reference = terms(request.expected);
    const answer = terms(request.output);
    const hits = [...reference].filter((t) => answer.has(t));
    const recall = reference.size === 0 ? 1 : hits.length / reference.size;
    // Curva suave: 60% de recall de términos ya es una respuesta equivalente en la práctica.
    const score = Math.min(1, recall / 0.6);
    return Promise.resolve({
      score,
      reasoning: `[offline] recall de términos de referencia ${(recall * 100).toFixed(0)}% (${hits.length}/${reference.size})`,
      costUsd: 0,
    });
  }
}
