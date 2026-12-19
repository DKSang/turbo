export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  readonly code: string;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  readonly filePath?: string;
  readonly line?: number;
  readonly column?: number;
  readonly schemaPath?: string;
  readonly resourceKind?: string;
  readonly resourceId?: string;
}

export interface ValidationResult<T = unknown> {
  readonly valid: boolean;
  readonly value?: T;
  readonly diagnostics: readonly Diagnostic[];
}

export class FactoryCompileError extends Error {
  readonly diagnostics: readonly Diagnostic[];

  constructor(message: string, diagnostics: readonly Diagnostic[]) {
    super(message);
    this.name = "FactoryCompileError";
    this.diagnostics = diagnostics;
  }
}
