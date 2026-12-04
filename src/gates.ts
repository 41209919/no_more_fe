// Gate layer: the loop from "what the human asked for" to "platform code".
//
// Three artifacts sit on one chain, each lower rung must carry every semantic unit
// of the rung above it, and nobody may invent semantics on their own behalf:
//
//   specs/<app>/brief.md   requirements, questions, decisions  (human / AI dialogue)
//   examples/<app>/x.mira  the model                             (AI)
//   specs/<app>/approval.json  the human sign-off, bound to digests
//
// Checks here answer three questions: does the IR cite a real requirement (or admit it
// is implementation-local), does every requirement have an implementation, and has the
// exact IR the reviewer looked at been approved. Codes NFE-5xx live with this module.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CODES, diag, type Diagnostic } from "./diagnostics.ts";
import type * as A from "./ast.ts";
import { machineDigest, TOOLCHAIN_VERSION, type Machine } from "./machine/compile.ts";

export interface BriefItem {
  kind: "REQ" | "Q" | "D";
  id: string;
  text: string;
  /** free-form source note after a "←" marker, e.g. who asked and when */
  source: string;
  /** answer for a question item, null while it stays open */
  answer: string | null;
  line: number;
}

export interface Brief {
  path: string;
  dir: string;
  text: string;
  digest: string;
  items: BriefItem[];
  /** blockquote lines: the user's own words, kept for the review pack */
  intent: string[];
}

export interface DeclTrace {
  /** "action addTask" */
  key: string;
  kind: string;
  name: string;
  ids: string[];
  local: boolean;
  normative: boolean;
  line: number;
  column: number;
}

export interface GateAnalysis {
  traces: DeclTrace[];
  untraced: DeclTrace[];
  /** requirement id -> declarations that implement it */
  coverage: Record<string, DeclTrace[]>;
  uncovered: BriefItem[];
  openQuestions: BriefItem[];
  unknownRefs: { trace: DeclTrace; ids: string[] }[];
}

/** Declarations that carry business semantics and therefore need a source. */
const NORMATIVE: { label: string; key: keyof A.Document }[] = [
  { label: "type", key: "types" },
  { label: "entity", key: "entities" },
  { label: "event", key: "events" },
  { label: "rule", key: "rules" },
  { label: "action", key: "actions" },
  { label: "screen", key: "screens" },
  { label: "invariant", key: "invariants" },
];

/** Declarations that may be traced but are not demanded (tests, copy, navigation). */
const OPTIONAL: { label: string; key: keyof A.Document }[] = [
  { label: "scenario", key: "scenarios" },
  { label: "flow", key: "flows" },
];

const ITEM_RE = /^\s*[-*]\s*\[([A-Za-z]+)[- ]?(\d+)\]\s*(.*)$/;
// answer line for a question: "- A: …", "A: …" or "回答：…"
const ANSWER_RE = /^\s*(?:[-*]\s*)?(?:[Aa](?:ns?)?\w*|回答)\s*[:：]\s*(.*)$/;
const ID_RE = /\b(?:REQ|Q|D)-[0-9][0-9A-Za-z_-]*\b/g;

function sha256(text: string): string {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
}

export function slugOf(irFile: string): string {
  const base = basename(irFile).replace(/\.mira$/i, "");
  return base || "app";
}

/** Where the brief for an IR file lives: --brief, next to the IR, or specs/<slug>/brief.md. */
export function findBrief(irFile: string, explicit?: string | null): Brief | null {
  const candidates = [explicit, join(dirname(irFile), "brief.md"), join("specs", slugOf(irFile), "brief.md")].filter(
    (p): p is string => !!p,
  );
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const path = resolve(candidate);
    const text = readFileSync(path, "utf8");
    return parseBrief(text, path, dirname(path));
  }
  return null;
}

export function expectedBriefPath(irFile: string): string {
  return join("specs", slugOf(irFile), "brief.md").replace(/\\/g, "/");
}

export function parseBrief(text: string, path: string, dir: string): Brief {
  const lines = text.split(/\r?\n/);
  const items: BriefItem[] = [];
  const intent: string[] = [];
  let open: BriefItem | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>/.test(line)) {
      const quote = line.replace(/^\s*>\s?/, "").trim();
      if (quote) intent.push(quote);
      continue;
    }
    const match = line.match(ITEM_RE);
    if (match) {
      const prefix = match[1].toUpperCase();
      if (prefix !== "REQ" && prefix !== "Q" && prefix !== "D") continue;
      const kind = prefix as BriefItem["kind"];
      const raw = match[3] ?? "";
      const [body, source] = raw.split("←");
      open = {
        kind,
        id: `${kind}-${match[2]}`,
        text: (body ?? "").trim(),
        source: (source ?? "").trim(),
        answer: null,
        line: i + 1,
      };
      items.push(open);
      continue;
    }
    if (open && open.kind === "Q" && !open.answer) {
      const answer = line.match(ANSWER_RE);
      if (answer && answer[1].trim()) {
        open.answer = answer[1].trim();
        open = null;
      } else if (line.trim() === "") {
        // keep scanning: an answer may sit on the next non-blank line
      } else if (/^\s*[-*]/.test(line)) {
        open = null;
      }
    }
  }
  return { path, dir, text, digest: sha256(text), items, intent };
}

/** Extract `@trace REQ-1, REQ-2` and `@local` from a declaration's doc note. */
export function tracesFromNote(note: string): { ids: string[]; local: boolean } {
  const found = new Set<string>();
  let local = /@local\b/.test(note);
  const traceBlock = /@trace\b([^@]*)/g;
  let block: RegExpExecArray | null;
  while ((block = traceBlock.exec(note))) {
    for (const id of block[1].match(ID_RE) ?? []) found.add(id);
  }
  for (const raw of note.match(/@(?:REQ|Q|D)-[0-9][0-9A-Za-z_-]*/g) ?? []) found.add(raw.slice(1));
  return { ids: [...found], local };
}

function declarations(doc: A.Document): { label: string; decl: A.Decl & { line: number; column: number }; normative: boolean }[] {
  const out: { label: string; decl: A.Decl & { line: number; column: number }; normative: boolean }[] = [];
  for (const group of NORMATIVE) {
    for (const decl of doc[group.key] as unknown as (A.Decl & { line: number; column: number })[]) {
      out.push({ label: group.label, decl, normative: true });
    }
  }
  for (const group of OPTIONAL) {
    for (const decl of doc[group.key] as unknown as (A.Decl & { line: number; column: number })[]) {
      out.push({ label: group.label, decl, normative: false });
    }
  }
  return out;
}

export function collectTraces(doc: A.Document): DeclTrace[] {
  return declarations(doc).map(({ label, decl, normative }) => {
    const { ids, local } = tracesFromNote(decl.note ?? "");
    return { key: `${label} ${decl.name}`, kind: label, name: decl.name, ids, local, normative, line: decl.line, column: decl.column };
  });
}

export function analyzeGates(doc: A.Document, brief: Brief | null): GateAnalysis {
  const traces = collectTraces(doc);
  const known = new Set((brief?.items ?? []).map((item) => item.id));
  const coverage: Record<string, DeclTrace[]> = {};
  const untraced: DeclTrace[] = [];
  const unknownRefs: { trace: DeclTrace; ids: string[] }[] = [];
  for (const trace of traces) {
    const missing = trace.ids.filter((id) => !known.has(id));
    if (missing.length) unknownRefs.push({ trace, ids: missing });
    for (const id of trace.ids) (coverage[id] ??= []).push(trace);
    if (trace.normative && !trace.local && !trace.ids.length) untraced.push(trace);
  }
  const requirements = brief ? brief.items.filter((item) => item.kind === "REQ") : [];
  const uncovered = requirements.filter((item) => !(coverage[item.id]?.length ?? false));
  const openQuestions = brief ? brief.items.filter((item) => item.kind === "Q" && !item.answer) : [];
  return { traces, untraced, coverage, uncovered, openQuestions, unknownRefs };
}

/** Traceability diagnostics: static facts about the IR/brief pair, no approval involved. */
export function gateDiagnostics(doc: A.Document, brief: Brief | null, analysis: GateAnalysis): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (!brief) {
    out.push(
      diag(
        CODES.BRIEF_MISSING,
        "info",
        "未找到需求单（brief），IR 的追溯检查被跳过",
        doc.file,
        doc.line,
        doc.column,
        `写一份需求单到 ${expectedBriefPath(doc.file)}，格式见 docs/spec/traceability.md`,
      ),
    );
    return out;
  }
  for (const { trace, ids } of analysis.unknownRefs) {
    out.push(
      diag(
        CODES.TRACE_UNKNOWN_REF,
        "error",
        `${trace.key} 的 @trace 引用了需求单里不存在的需求 ${ids.join(", ")}`,
        doc.file,
        trace.line,
        trace.column,
        `先往 ${brief.path} 增删条目，或改掉这条声明的标记；不许凭空发明需求`,
      ),
    );
  }
  for (const trace of analysis.untraced) {
    out.push(
      diag(
        CODES.TRACE_MISSING,
        "warning",
        `${trace.key} 没有来源：既没有 @trace，也没有标 @local`,
        doc.file,
        trace.line,
        trace.column,
        `标 @trace REQ-xx 指回需求单，或标 @local 说明是实现自造的辅助对象`,
      ),
    );
  }
  for (const item of analysis.uncovered) {
    out.push(
      diag(
        CODES.TRACE_UNCOVERED,
        "warning",
        `需求 ${item.id} 在 IR 里没有任何实现：${item.text}`,
        brief.path,
        item.line,
        1,
        "让某个声明 @trace 到这条需求，或从需求单删掉它",
      ),
    );
  }
  for (const item of analysis.openQuestions) {
    out.push(
      diag(
        CODES.QUESTION_OPEN,
        "warning",
        `提问 ${item.id} 还没有回答：${item.text}`,
        brief.path,
        item.line,
        1,
        "答一行“A: …”，或把提问改成决策 D-*",
      ),
    );
  }
  return out;
}

export interface Approval {
  kind: "nfe-approval";
  app: string;
  irFile: string;
  irDigest: string;
  briefDigest: string | null;
  approvedBy: string;
  note: string;
  approvedAt: string;
  toolchain: string;
  verified: { depth: number; instances: number; findings: number; statesExplored: number; scenariosPassed: number; scenariosTotal: number };
}

export type ApprovalStatus = "approved" | "stale-ir" | "stale-brief" | "missing";

export function approvalPath(brief: Brief | null, irFile: string): string {
  const dir = brief ? brief.dir : join("specs", slugOf(irFile));
  return join(dir, "approval.json");
}

export function readApproval(path: string): Approval | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && parsed.kind === "nfe-approval" ? (parsed as Approval) : null;
  } catch {
    return null;
  }
}

export function approvalStatus(approval: Approval | null, machine: Machine, brief: Brief | null): ApprovalStatus {
  if (!approval) return "missing";
  if (approval.irDigest !== machineDigest(machine)) return "stale-ir";
  if ((approval.briefDigest ?? null) !== (brief ? brief.digest : null)) return "stale-brief";
  if (machine.meta.app && approval.app && approval.app !== machine.meta.app) return "stale-ir";
  return "approved";
}

/** What blocks a sign-off: everything a reviewer could not reasonably approve past. */
export interface GateInputs {
  machine: Machine;
  doc: A.Document;
  brief: Brief | null;
  analysis: GateAnalysis;
  diagnostics: Diagnostic[];
  verifyFindings: { severity: string; code: string; message: string }[];
  scenarios: { name: string; pass: boolean; error?: string | null }[];
}

export function gateBlockers(inputs: GateInputs): string[] {
  const blockers: string[] = [];
  const errors = inputs.diagnostics.filter((d) => d.severity === "error");
  if (errors.length) blockers.push(`静态检查有 ${errors.length} 条错误（${[...new Set(errors.map((d) => d.code))].join(", ")}）`);
  if (!inputs.brief) blockers.push(`缺少需求单：先写 ${expectedBriefPath(inputs.doc.file)}`);
  if (inputs.analysis.unknownRefs.length) blockers.push(`${inputs.analysis.unknownRefs.length} 处 @trace 引用了不存在的需求（NFE-501）`);
  if (inputs.analysis.untraced.length)
    blockers.push(`${inputs.analysis.untraced.length} 个规范性声明没有来源标注（NFE-502）：${inputs.analysis.untraced.map((t) => t.key).join(", ")}`);
  if (inputs.analysis.uncovered.length) blockers.push(`${inputs.analysis.uncovered.length} 条需求没有实现（NFE-503）：${inputs.analysis.uncovered.map((i) => i.id).join(", ")}`);
  if (inputs.analysis.openQuestions.length) blockers.push(`${inputs.analysis.openQuestions.length} 个提问未回答（NFE-507）：${inputs.analysis.openQuestions.map((i) => i.id).join(", ")}`);
  const badFindings = inputs.verifyFindings.filter((f) => f.severity === "error");
  if (badFindings.length) blockers.push(`模型检查有 ${badFindings.length} 条反例（${[...new Set(badFindings.map((f) => f.code))].join(", ")}）`);
  const failed = inputs.scenarios.filter((s) => !s.pass);
  if (failed.length) blockers.push(`验收场景失败 ${failed.length}/${inputs.scenarios.length}：${failed.map((s) => s.name).join(", ")}`);
  return blockers;
}

export interface GatePayload {
  brief: { path: string; digest: string; requirements: number; questions: number; openQuestions: number; decisions: number } | null;
  trace: { normative: number; traced: number; local: number; untraced: string[] };
  coverage: { requirements: number; covered: number; uncovered: string[] };
  approval: { path: string; status: ApprovalStatus; approvedBy?: string; approvedAt?: string; irDigest?: string; briefDigest?: string | null };
}

export function gatePayload(machine: Machine, brief: Brief | null, analysis: GateAnalysis, approvalFile: string, status: ApprovalStatus, approval: Approval | null): GatePayload {
  const normative = analysis.traces.filter((t) => t.normative);
  const requirements = brief ? brief.items.filter((item) => item.kind === "REQ") : [];
  return {
    brief: brief
      ? {
          path: brief.path,
          digest: brief.digest,
          requirements: requirements.length,
          questions: brief.items.filter((i) => i.kind === "Q").length,
          openQuestions: brief.items.filter((i) => i.kind === "Q" && !i.answer).length,
          decisions: brief.items.filter((i) => i.kind === "D").length,
        }
      : null,
    trace: {
      normative: normative.length,
      traced: normative.filter((t) => t.ids.length > 0).length,
      local: normative.filter((t) => t.local).length,
      untraced: analysis.untraced.map((t) => t.key),
    },
    coverage: {
      requirements: requirements.length,
      covered: requirements.length - analysis.uncovered.length,
      uncovered: analysis.uncovered.map((i) => i.id),
    },
    approval: {
      path: approvalFile,
      status,
      approvedBy: approval?.approvedBy,
      approvedAt: approval?.approvedAt,
      irDigest: approval?.irDigest,
      briefDigest: approval?.briefDigest ?? null,
    },
  };
}

export function writeApproval(path: string, approval: Approval): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(approval, null, 2) + "\n", "utf8");
}

export function makeApproval(inputs: {
  machine: Machine;
  brief: Brief | null;
  by: string;
  note: string;
  depth: number;
  instances: number;
  findings: number;
  statesExplored: number;
  scenarios: { name: string; pass: boolean }[];
}): Approval {
  return {
    kind: "nfe-approval",
    app: inputs.machine.meta.app,
    irFile: inputs.machine.meta.sourceFile,
    irDigest: machineDigest(inputs.machine),
    briefDigest: inputs.brief ? inputs.brief.digest : null,
    approvedBy: inputs.by,
    note: inputs.note,
    approvedAt: new Date().toISOString(),
    toolchain: TOOLCHAIN_VERSION,
    verified: {
      depth: inputs.depth,
      instances: inputs.instances,
      findings: inputs.findings,
      statesExplored: inputs.statesExplored,
      scenariosPassed: inputs.scenarios.filter((s) => s.pass).length,
      scenariosTotal: inputs.scenarios.length,
    },
  };
}

/** Diagnostic the CLI emits when platform code is requested without a matching sign-off. */
export function approvalRefusal(approvalFile: string, status: ApprovalStatus, approval: Approval | null, doc: A.Document): Diagnostic {
  const why =
    status === "stale-ir"
      ? `IR 指纹在拍板之后又变了${approval ? `（拍板于 ${approval.approvedAt}，批准人 ${approval.approvedBy}）` : ""}`
      : status === "stale-brief"
        ? "需求单在拍板之后又变了"
        : "还没有拍板记录";
  return diag(
    CODES.APPROVAL_REQUIRED,
    "error",
    `拒绝生成平台代码：${why}`,
    doc.file,
    doc.line,
    doc.column,
    `先跑 nfe review，看清反馈件，再 nfe approve <file.mira> --by "你的名字"（记录到 ${approvalFile.replace(/\\/g, "/")}）；绕过门径请用 --skip-gate`,
  );
}

export function unapprovedWarning(approvalFile: string, status: ApprovalStatus, doc: A.Document): Diagnostic {
  return diag(
    CODES.SKIPPED_GATE,
    "warning",
    `--skip-gate 生效：平台代码未经拍板（${status === "missing" ? "无拍板记录" : "拍板与当前 IR 不符"}）`,
    doc.file,
    doc.line,
    doc.column,
    `正常流程是先 nfe approve，把结论写进 ${approvalFile.replace(/\\/g, "/")}`,
  );
}

/** Everything the gate layer knows about one IR file, built once per CLI run. */
export interface GateContext {
  irFile: string;
  brief: Brief | null;
  analysis: GateAnalysis;
  approvalFile: string;
  approval: Approval | null;
  approvalState: ApprovalStatus;
  payload: GatePayload;
  diagnostics: Diagnostic[];
}

export function buildGateContext(doc: A.Document, machine: Machine, opts: { irFile: string; briefPath?: string | null }): GateContext {
  const brief = findBrief(opts.irFile, opts.briefPath);
  const analysis = analyzeGates(doc, brief);
  const approvalFile = approvalPath(brief, opts.irFile);
  const approval = readApproval(approvalFile);
  const state = approvalStatus(approval, machine, brief);
  return {
    irFile: opts.irFile,
    brief,
    analysis,
    approvalFile,
    approval,
    approvalState: state,
    payload: gatePayload(machine, brief, analysis, approvalFile, state, approval),
    diagnostics: gateDiagnostics(doc, brief, analysis),
  };
}
