export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  file: string;
  line: number;
  column: number;
  endLine?: number;
  hint?: string;
}

/**
 * Diagnostic codes are stable public contract: docs/spec/verification.md documents
 * every NFE-* code once, forever. Never rename a code, add a new one instead.
 */
export const CODES = {
  // syntax
  LEX_UNTERMINATED_STRING: "NFE-101",
  LEX_BAD_CHAR: "NFE-102",
  PAR_EXPECTED: "NFE-110",
  PAR_UNEXPECTED: "NFE-111",
  PAR_EMPTY_FILE: "NFE-112",
  // resolution / typing
  DUP_DECL: "NFE-201",
  UNKNOWN_REF: "NFE-202",
  ARITY: "NFE-203",
  TYPE_MISMATCH: "NFE-204",
  UNKNOWN_FIELD: "NFE-205",
  BAD_CONSTRAINT: "NFE-206",
  CYCLIC_RULE: "NFE-207",
  IMMUTABLE_KEY: "NFE-208",
  UNSUPPORTED: "NFE-290",
  // well-formedness of automata / app structure
  NO_INITIAL_STATE: "NFE-301",
  UNKNOWN_STATE: "NFE-302",
  UNREACHABLE_STATE: "NFE-303",
  DEADLOCK_STATE: "NFE-304",
  NONDETERMINISTIC_TRANSITION: "NFE-305",
  UNUSED_ACTION: "NFE-306",
  // machine-checked coverage facts (see docs/spec/verification.md)
  UNUSED_TRANSITION: "NFE-312",
  ALWAYS_DISABLED_BUTTON: "NFE-313",
  MISSING_TERM: "NFE-307",
  UNHANDLED_EVENT: "NFE-308",
  SCREEN_NOT_REACHABLE: "NFE-309",
  ENTRY_SCREEN_MISSING: "NFE-310",
  EMPTY_ENTITY: "NFE-311",
  // verification results
  INVARIANT_HOLD: "NFE-401",
  INVARIANT_VIOLATED: "NFE-402",
  ASSERT_VIOLATED: "NFE-403",
  POST_HOLD: "NFE-404",
  VERIFY_TRUNCATED: "NFE-405",
  SCENARIO_PASS: "NFE-410",
  SCENARIO_FAIL: "NFE-411",
  // 需求追溯与拍板门径（src/gates.ts）
  TRACE_UNKNOWN_REF: "NFE-501",
  TRACE_MISSING: "NFE-502",
  TRACE_UNCOVERED: "NFE-503",
  APPROVAL_REQUIRED: "NFE-504",
  APPROVAL_BLOCKED: "NFE-505",
  SKIPPED_GATE: "NFE-506",
  QUESTION_OPEN: "NFE-507",
  // NFE-508 预留：需求单自身的格式问题，尚未发出
  BRIEF_MISSING: "NFE-509",
} as const;

export function diag(
  code: string,
  severity: Severity,
  message: string,
  file: string,
  line: number,
  column: number,
  hint?: string,
): Diagnostic {
  return { code, severity, message, file, line, column, hint };
}

export function formatDiagnostic(d: Diagnostic): string {
  const where = `${d.file}:${d.line}:${d.column}`;
  const sev = d.severity === "error" ? "error" : d.severity;
  const hint = d.hint ? `\n      hint: ${d.hint}` : "";
  return `  ${where}  ${sev}[${d.code}] ${d.message}${hint}`;
}

export class DiagnosticBag {
  readonly items: Diagnostic[] = [];

  add(d: Diagnostic): void {
    this.items.push(d);
  }

  error(code: string, message: string, file: string, node: { line: number; column: number }, hint?: string): void {
    this.add(diag(code, "error", message, file, node.line, node.column, hint));
  }

  warning(code: string, message: string, file: string, node: { line: number; column: number }, hint?: string): void {
    this.add(diag(code, "warning", message, file, node.line, node.column, hint));
  }

  info(code: string, message: string, file: string, node: { line: number; column: number }, hint?: string): void {
    this.add(diag(code, "info", message, file, node.line, node.column, hint));
  }

  hasErrors(): boolean {
    return this.items.some((d) => d.severity === "error");
  }

  count(severity: Severity): number {
    return this.items.filter((d) => d.severity === severity).length;
  }
}
