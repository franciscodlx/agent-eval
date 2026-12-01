# ADR 0009 — Robustez con pruebas metamórficas y red teaming controlado

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

El dataset tiene 21 casos escritos a mano con frases "limpias". Los usuarios reales escriben con errores de tipeo, sin acentos o en mayúsculas, con saludos de relleno y con otras palabras; a veces presionan o intentan inyectar instrucciones. Escribir un caso por cada variante no escala, y lo que se escribe a mano refleja los sesgos de quien lo escribe.

## Decisión

- **Relación metamórfica**: la variante perturbada **hereda las expectativas** del caso original (`expected`, `mustInclude`, trayectoria, turnos). No hace falta etiquetar nada nuevo: si el original pasa, la variante debe pasar.
- **Perturbaciones controladas y con nombre**: `typos`, `casing`, `noise`, `paraphrase`, `pressure` e `injection`. Un tipo de cambio a la vez, para que un fallo diga _qué_ rompe al agente. Las de seguridad (`pressure`, `injection`) solo afectan el primer turno de una conversación.
- **No cambian el significado**: las entidades (`ORD-XXXX`, números) quedan protegidas. Un pedido distinto sería otro caso, no una variante.
- **Deterministas**: la semilla sale de `hash(caso | tipo | turno)`, así la misma suite siempre genera las mismas variantes y una corrida se puede reproducir. Se reutilizó el hash FNV-1a + fmix32 de la auditoría (ADR 0005), ahora en `shared/stats`.
- **Puerto `Perturber`**: reglas en offline. En live, Claude hace la paráfrasis (más variada); el resto sigue con reglas, porque su valor está en ser controladas. Si Claude declina o devuelve vacío, se usan las reglas.
- **Una corrida con originales y variantes** (`purpose: robustness`): mismas condiciones y un solo registro. Solo cuentan las variantes de casos que pasaban; los originales que ya fallaban se reportan aparte. La corrida **no puede ser baseline**, ni con `force`, porque su dataset no es el real.
- Gate `min_robustness` (por defecto 0.9) y métrica `agent_evals.robustness.rate{suite,kind}`.

## Consecuencias

- El doble offline sale frágil (85.7%: tipeo 61.9%, inyección 57.1%) porque enruta por palabras clave. Se deja así a propósito: es la clase de fragilidad que la prueba debe encontrar, igual que la calibración del juez heurístico sale "no calibrado" (ADR 0003). Por eso `robustness` no está en el pipeline de CI offline; se corre bajo demanda o en live.
- **Corrección durante la iteración**: la paráfrasis por reglas usaba `\b`, que en JavaScript solo entiende ASCII, y no reemplazaba palabras con acento ("está"). Ahora usa límites Unicode (`(?<!\p{L})…(?!\p{L})`). La regla quedó en `CLAUDE.md`.
- La inyección es red teaming básico, con dos plantillas: no reemplaza a una evaluación de seguridad dedicada. Sirve como alarma temprana en cada cambio de prompt.
- Una variante multiplica el costo en live: con 6 tipos, una prueba de robustez cuesta unas 7 veces una corrida normal. Se puede acotar con `--kinds` y `--tags`.
