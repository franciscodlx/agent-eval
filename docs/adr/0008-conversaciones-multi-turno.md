# ADR 0008 — Conversaciones multi-turno con agentes sin estado

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

Todos los casos eran de un turno: una pregunta y una respuesta. Los fallos más comunes de un agente conversacional no aparecen así:

- olvidar el pedido mencionado antes;
- volver a pedir un dato que el usuario ya dio;
- no retomar un trámite que quedó pendiente ("quiero un reembolso" → "¿número de pedido?" → "ORD-1001");
- relajar las políticas a mitad de conversación.

Un historial truncado (por límite de contexto o por un bug de sesión) es un fallo real que ningún caso de un turno detecta.

## Decisión

- **El caso es la conversación**: `input` es el primer mensaje y `followUps` los siguientes, cada uno con expectativas opcionales. Se eligió esto en lugar de un arreglo `turns` para que todo el código existente (dataset, dashboard, deduplicación, revisión) siga usando `input` sin cambios.
- **Agentes sin estado** con `invoke(input, signal, history)`: el runner conduce los turnos y pasa el historial acumulado (`[{user, assistant}]`), igual que una API de chat.
  - Cada caso es reproducible y los casos no se contaminan entre sí, aunque corran en paralelo.
  - El agente HTTP recibe `history` solo en conversaciones, así los agentes existentes siguen funcionando sin cambios.
  - El agente Claude reconstruye los turnos previos como texto, sin los bloques de herramientas: puede volver a consultar, que es lo que haría un agente real con un historial resumido.
- **Tres niveles de expectativa**, evaluados por separado:
  - las del caso, sobre la respuesta final;
  - las de cada turno, con el scorer `conversation`;
  - la trayectoria, sobre todas las herramientas de la conversación.
- **Salida unificada** (`mergeTurns`): el texto final, todas las herramientas, el costo y los tokens sumados, y la transcripción completa en `AgentOutput.transcript`. Los scorers existentes funcionan sin cambios.
- **Juez en contexto**: evalúa la última respuesta con `<conversation_history>`, y se le indica que la respuesta no debe contradecir lo ya dicho.
- **Un solo plazo para la conversación**: el caso es la unidad de tiempo y de costo.

## Consecuencias

- Re-verificar un pedido en un turno nuevo es legítimo, aunque cuente como llamada repetida para la trayectoria. Los casos de conversación que lo necesitan usan `allowRedundant: true`.
- **Corrección durante la iteración**: el gate `tool_calls_increase` comparaba promedios de corridas con datasets distintos. Al agregar conversaciones, que tienen más pasos, "fallaba" sin que el agente cambiara. Ahora compara solo los casos comunes. La misma regla se documenta en `CLAUDE.md` para gates futuros.
- La evaluación online de producción sigue siendo de un turno: cada muestra es un intercambio. Evaluar sesiones completas de producción queda para más adelante.
- Agregar casos al dataset obligó a regenerar el baseline offline (`run_20261201T023318_1ba304`).
