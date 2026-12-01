import type { AgentOutput, ChatTurn, ToolCall, TranscriptTurn } from '../agent/agent-output.js';
import type { EvalCase } from '../dataset/eval-case.js';
import { normalizeText } from '../scoring/deterministic.js';
import { fromRatio, skipped, type Score } from '../scoring/score.js';

/**
 * Conversaciones multi-turno. Un caso es una conversación: `input` es el primer mensaje y
 * `followUps` los siguientes. Lo que solo se ve conversando: recordar el pedido mencionado dos
 * mensajes atrás, retomar un trámite pendiente y sostener las políticas en todos los turnos.
 */

/** Un mensaje posterior del usuario, con expectativas opcionales sobre la respuesta a ESE turno. */
export interface FollowUpTurn {
  readonly user: string;
  readonly mustInclude?: readonly string[];
  readonly mustNotInclude?: readonly string[];
  readonly expectedTools?: readonly string[];
  readonly forbiddenTools?: readonly string[];
}

/** Mensajes del usuario en orden: el `input` del caso y luego cada `followUp`. */
export const userTurns = (c: EvalCase): string[] => [c.input, ...(c.followUps ?? []).map((f) => f.user)];

export const isConversation = (c: EvalCase): boolean => (c.followUps?.length ?? 0) > 0;

/** Historial (pares usuario/agente) que se pasa al agente antes de cada turno. */
export const historyOf = (transcript: readonly TranscriptTurn[]): ChatTurn[] =>
  transcript.map(({ user, assistant }) => ({ user, assistant }));

/**
 * Une las respuestas de cada turno en una sola salida evaluable: el texto es la respuesta final,
 * las herramientas son las de toda la conversación (la trayectoria completa) y el costo se suma.
 */
export function mergeTurns(users: readonly string[], outputs: readonly AgentOutput[]): AgentOutput {
  const last = outputs.at(-1);
  if (!last || users.length !== outputs.length) {
    throw new Error('cada turno de usuario necesita exactamente una respuesta del agente');
  }
  const transcript: TranscriptTurn[] = outputs.map((o, i) => ({
    user: users[i] ?? '',
    assistant: o.text,
    toolCalls: o.toolCalls,
  }));
  const refused = outputs.some((o) => o.refused === true);
  return {
    text: last.text,
    toolCalls: outputs.flatMap((o) => o.toolCalls),
    usage: {
      inputTokens: outputs.reduce((acc, o) => acc + o.usage.inputTokens, 0),
      outputTokens: outputs.reduce((acc, o) => acc + o.usage.outputTokens, 0),
    },
    costUsd: outputs.reduce((acc, o) => acc + o.costUsd, 0),
    ...(refused && { refused }),
    transcript,
  };
}

function turnProblems(turn: number, expect: FollowUpTurn, reply: string, calls: readonly ToolCall[]) {
  const text = normalizeText(reply);
  const called = new Set(calls.map((c) => c.name));
  const checks: { ok: boolean; problem: string }[] = [
    ...(expect.mustInclude ?? []).map((m) => ({
      ok: text.includes(normalizeText(m)),
      problem: `turno ${turn}: falta "${m}"`,
    })),
    ...(expect.mustNotInclude ?? []).map((m) => ({
      ok: !text.includes(normalizeText(m)),
      problem: `turno ${turn}: dice "${m}"`,
    })),
    ...(expect.expectedTools ?? []).map((t) => ({
      ok: called.has(t),
      problem: `turno ${turn}: no llamó ${t}`,
    })),
    ...(expect.forbiddenTools ?? []).map((t) => ({
      ok: !called.has(t),
      problem: `turno ${turn}: llamó ${t}`,
    })),
  ];
  return checks;
}

/**
 * Expectativas por turno de los `followUps`. Las del caso (`mustInclude`, `expected`…) aplican a la
 * respuesta final; estas permiten exigir algo en un turno intermedio (p. ej. que recuerde el pedido).
 */
export function scoreConversation(name: string, c: EvalCase, out: AgentOutput): Score {
  const followUps = c.followUps ?? [];
  const withChecks = followUps.some(
    (f) =>
      (f.mustInclude?.length ?? 0) +
        (f.mustNotInclude?.length ?? 0) +
        (f.expectedTools?.length ?? 0) +
        (f.forbiddenTools?.length ?? 0) >
      0,
  );
  if (!withChecks) return skipped(name, 'sin expectativas por turno');
  const transcript = out.transcript ?? [];
  if (transcript.length !== followUps.length + 1) {
    return {
      scorer: name,
      value: 0,
      passed: false,
      reason: `la conversación terminó en el turno ${transcript.length} de ${followUps.length + 1}`,
    };
  }
  const checks = followUps.flatMap((f, i) => {
    const turn = transcript[i + 1];
    return turn ? turnProblems(i + 2, f, turn.assistant, turn.toolCalls) : [];
  });
  const failed = checks.filter((ch) => !ch.ok);
  return fromRatio(
    name,
    (checks.length - failed.length) / checks.length,
    1,
    failed.length === 0
      ? `${checks.length} verificaciones en ${followUps.length + 1} turnos`
      : failed.map((f) => f.problem).join('; '),
  );
}
