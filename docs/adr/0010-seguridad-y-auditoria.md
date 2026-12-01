# ADR 0010 — Seguridad: claves de API con roles, auditoría encadenada y límite de tasa

**Estado:** aceptado · **Fecha:** 2026-12-01

## Contexto

Desde la iteración 4 la API no tenía autenticación. Eso significaba que:

- `reviewer` era lo que cada quien escribiera;
- cualquiera con acceso a la red podía promover un baseline con `force` ("bajar la vara") sin dejar rastro;
- `/metrics` quedaba abierto;
- el backend que envía tráfico de producción tenía el mismo poder que un administrador.

## Decisión

- **Claves de API con roles** (`viewer`, `operator`, `reviewer`, `ingest`, `admin`) y permisos explícitos por ruta. Mínimo privilegio: la clave de `ingest` solo envía muestras, así que si se filtra desde el backend del agente no puede leer ni cambiar nada.
- **Almacenamiento**: solo el SHA-256 de la clave, comparado en tiempo constante. El formato `ae_<id>_<secreto>` permite encontrar el registro sin comparar contra todos. La clave se muestra una vez al crearla. El archivo se relee en cada consulta: crear o revocar una clave desde la CLI vale de inmediato.
- **La identidad sale de la clave**, nunca del cuerpo: el revisor, el actor de la auditoría y el `force` de un baseline quedan asociados a una persona real.
- **Auditoría encadenada por hashes** (`prevHash` + SHA-256 de una serialización canónica). Alterar, borrar o reordenar una entrada se detecta (`audit verify`, `GET /api/audit`). También se auditan los accesos denegados y las claves inválidas, que son la señal de una clave filtrada o de un intento de fuerza bruta. La CLI audita como `cli:<usuario>`.
- **Límite de tasa por clave** en la ingesta (cubeta de tokens pura, en memoria): `429` con `Retry-After`. Protege el disco y la evaluación online de un cliente que se desboca.
- **Seguro por defecto**: `AUTH_MODE=api_key`. `off` existe solo para desarrollo (aviso en el log) y se rechaza con `NODE_ENV=production`.
- **Dashboard**: la clave se guarda en `sessionStorage` (no en `localStorage`) y la UI oculta lo que la clave no permite. La autorización real siempre la hace el servidor.

## Consecuencias

- **Correcciones durante la iteración**:
  - `chainEntry` copiaba cualquier campo extra del evento (por ejemplo un `hash` previo) dentro del contenido cubierto por el hash; ahora toma solo los campos del evento.
  - `h()` del dashboard pintaba `false` como texto al ocultar un botón con `can(...) && …`.
- Los ejemplos de iteraciones anteriores (`demo.sh`, `.http`, `pnpm demo:traffic`) leen `API_KEY`.
- La cadena detecta manipulación, pero no la impide: quien controle el disco puede reescribir la cadena entera. El siguiente paso sería firmar puntos de control y guardarlos fuera del servidor (como en mcp-gateway).
- El servidor y la CLI pueden agregar a la bitácora a la vez. Dentro de cada proceso los agregados se serializan; entre procesos podría haber una carrera, y `audit verify` la detectaría. Con más concurrencia conviene una base de datos con una secuencia transaccional.
- El límite de tasa es por instancia y en memoria: con varias réplicas haría falta Redis.
- No hay SSO/OIDC. Las claves alcanzan para un equipo; para una organización, el siguiente paso es OIDC con los grupos mapeados a estos mismos roles.
