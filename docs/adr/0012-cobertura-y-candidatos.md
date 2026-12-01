# ADR 0012 — Cobertura del dataset frente a producción y casos candidatos con revisión humana

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

El dataset se escribía a mano y crecía caso por caso (promover una muestra, aceptar una etiqueta). Nadie podía responder "¿qué parte de lo que preguntan los usuarios está probada?". El síntoma: el tráfico nuevo (envíos, facturas, pagos, una dosis pediátrica) pasaba la evaluación online, porque sin un caso solo aplican el juez genérico y los guardrails, y no estaba en ningún caso.

## Decisión

- **Cobertura determinista, sin LLM**: Jaccard de términos normalizados entre cada muestra reciente y los casos. La normalización quita acentos y mayúsculas, reduce plurales simples y reemplaza entidades por su tipo (`ORD-XXXX`, `REF-XXXX`, números).
  - Es barata, reproducible, se puede correr en cada request del dashboard y no tiene costo en offline.
  - Gate `min_production_coverage`, que queda `skipped` hasta reunir `minSamples`.
- **Huecos agrupados**: las muestras no cubiertas se agrupan de forma voraz (la más reciente como representante) y se ordenan por prioridad `tamaño × (1 + 2·tasa de fallo)`. Cada grupo se reporta con el caso más parecido, o ninguno si no comparte términos.
- **Otras dimensiones**: herramientas usadas en producción sin ningún caso, scorers que casi nunca aplican y casos por etiqueta.
- **Casos candidatos**, nunca automáticos: una propuesta por hueco o por fallo de producción que una persona no marcó como correcto. Se deduplican contra los candidatos vigentes. Aceptar exige al menos una expectativa, permite editarlas y queda auditado; rechazar exige motivo.
- **Redactor como puerto**:
  - **Por reglas** (offline): hereda etiquetas del caso más parecido y no propone `mustInclude`/`expectedTools` a partir de la respuesta del agente, porque eso fijaría su comportamiento, sea correcto o no.
  - **Claude** (live): propone expectativas concretas y filtra herramientas desconocidas. Si declina, se usa el redactor por reglas.
- **Nuevo repositorio con los tres adaptadores**: memoria, archivos y PostgreSQL (migración v2), incluido en el contrato de almacenamiento y en `storage import`, como exige la regla de la iteración 10.

## Consecuencias

- **Similitud léxica**: puede dar cobertura optimista. "Quiero cancelar mi pedido" se parece a "Quiero un reembolso del pedido" aunque la intención es otra. Lo muestra un test y lo documenta el README. Cambiar a embeddings (live) sería otra implementación del mismo cálculo.
- **Corrección durante la iteración**: "envíos" y "envío" partían el mismo tema en dos grupos; se agregó una reducción de plurales simple. Un "caso más parecido" con similitud 0 se mostraba igual; ahora se omite. El orden solo por tamaño dejaba al final un tema de dosis con 100% de fallos; por eso se agregó la prioridad ponderada por fallos.
- La cobertura se calcula sobre las últimas 500 muestras. Un tema nuevo pequeño puede quedar bajo el umbral del gate mientras el tráfico viejo domine la ventana; por eso los huecos se listan aunque el gate pase.
- Aceptar un candidato cambia el dataset: hay que regenerar el baseline en el mismo PR, como con cualquier cambio de dataset.
