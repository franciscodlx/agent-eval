/** Error de reglas de negocio: entrada inválida o estado imposible. Nunca es un fallo técnico. */
export class DomainError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export class NotFoundError extends DomainError {
  constructor(entity: string, id: string) {
    super(`${entity} '${id}' no existe`, 'not_found');
    this.name = 'NotFoundError';
  }
}
