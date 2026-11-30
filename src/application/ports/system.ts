export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface Logger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

/** Metadatos del código evaluado (commit, rama) para que cada corrida sea trazable. */
export interface SourceInfo {
  gitSha?: string;
  gitRef?: string;
}
