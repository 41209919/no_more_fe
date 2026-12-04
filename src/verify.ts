import type { Machine } from "./machine/compile.ts";
import * as vm from "./machine/vm.js";

export interface VerifyOptions {
  /** maximum action steps explored from the initial state */
  depth: number;
  /** maximum instances kept per entity collection (state-space bound) */
  instances: number;
  /** stop after this many states are discovered */
  maxStates?: number;
}

export interface TraceStep {
  action: string;
  args: Record<string, unknown>;
  note?: string;
}

export interface Finding {
  code: string;
  severity: "error" | "warning";
  message: string;
  trace?: TraceStep[];
  detail?: string;
}

export interface Coverage {
  statesExplored: number;
  stepsExplored: number;
  truncated: boolean;
  maxDepthReached: number;
  automatonStates: { entity: string; state: string; visits: number }[];
  transitions: { entity: string; transition: string; fires: number }[];
  actions: { action: string; enabledVisits: number; refused: Record<string, number> };
  buttons: { screen: string; label: string; action: string; enabledVisits: number }[];
  scenarios: { scenario: string; pass: boolean }[];
}

export interface VerifyResult {
  ok: boolean;
  options: VerifyOptions;
  findings: Finding[];
  coverage: Coverage;
}

const TEXT_POOL = ["a", "bb", "任务一"];
const ID_SENTINEL = "__missing__";

function constraintOf(field: any, name: string): any | null {
  for (const c of field.constraints ?? []) if (c.name === name) return c;
  return null;
}

function literalOf(node: any): number | null {
  return node && node.kind === "Lit" && typeof node.value === "number" ? node.value : null;
}

/** Whether a candidate string satisfies a @len bound on a parameter or field. */
function fitsLength(field: any, text: string): boolean {
  const len = constraintOf(field, "len");
  if (!len) return true;
  const lo = literalOf(len.args?.[0]?.from ?? len.args?.[0]);
  const hi = literalOf(len.args?.[0]?.to ?? len.args?.[1]);
  if (lo === null || hi === null) return true;
  return text.length >= lo && text.length <= hi;
}

/** Finite abstraction of a parameter domain; the checker explores these values only. */
function candidatesFor(machine: Machine, state: any, param: any, bound: number): unknown[] {
  const type = machine.types.find((t: any) => t.name === param.type) as any;
  if (type && type.kind === "enum") return type.members.slice(0, 4);
  switch (param.type) {
    case "Bool":
      return [true, false];
    case "Int":
    case "Decimal":
    case "Time": {
      const range = constraintOf(param, "range");
      if (range) {
        const lo = literalOf(range.args[0]) ?? 0;
        const hi = literalOf(range.args[1]) ?? lo + 2;
        const mid = Math.round((lo + hi) / 2);
        return [...new Set([lo, mid, hi])].slice(0, 3);
      }
      return [0, 1, 2].slice(0, 3);
    }
    case "Text": {
      const len = constraintOf(param, "len");
      let pool = TEXT_POOL;
      if (len) {
        const lo = literalOf(len.args[0]?.from ?? len.args[0]) ?? 0;
        const hi = literalOf(len.args[0]?.to ?? len.args[1]) ?? 8;
        pool = TEXT_POOL.filter((s) => s.length >= lo && s.length <= hi);
        if (!pool.length) pool = ["a".repeat(Math.max(1, lo))];
      }
      return pool.slice(0, 3);
    }
    case "ID": {
      // known instances plus a few invented keys, so an action keyed by an ID parameter is still
      // explorable from the initial state instead of being pruned as having an empty domain
      const ids = new Set<string>();
      for (const name of Object.keys(state.entities)) for (const id of Object.keys(state.entities[name])) ids.add(id);
      const pool = [...[...ids].sort().slice(-bound), ID_SENTINEL, "i1", "i2"].filter((id) => fitsLength(param, id));
      return [...new Set(pool)];
    }
    default:
      return [];
  }
}

function* combos(lists: unknown[][]): Generator<unknown[]> {
  if (!lists.length) {
    yield [];
    return;
  }
  const [head, ...rest] = lists;
  for (const value of head) {
    for (const tail of combos(rest)) yield [value, ...tail];
  }
}

function argNames(params: any[]): string[] {
  return params.map((p) => p.name);
}

function overInstanceBound(machine: Machine, state: any, bound: number): boolean {
  for (const ent of machine.entities as any[]) {
    if ((ent.collection ?? true) && Object.keys(state.entities[ent.name] ?? {}).length > bound) return true;
  }
  return false;
}

function renderArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`)
    .join(", ");
}

/**
 * Bounded model check over the compiled machine: enumerate reachable states by applying every
 * enabled action with finitely abstracted arguments, and evaluate every invariant in each state.
 */
export function verify(machine: Machine, options: VerifyOptions): VerifyResult {
  const maxStates = options.maxStates ?? 20000;
  const findings: Finding[] = [];
  const automatonVisits = new Map<string, number>();
  const transitionFires = new Map<string, number>();
  const actionEnabled = new Map<string, number>();
  const actionRefused = new Map<string, Map<string, number>>();
  const buttonEnabled = new Map<string, number>();
  const violatedInvariants = new Set<string>();
  const visitedStates = new Set<string>();

  for (const ent of machine.entities as any[]) {
    if (!ent.machine) continue;
    for (const s of ent.machine.states) automatonVisits.set(`${ent.name}.${s}`, 0);
    for (const t of ent.machine.transitions) transitionFires.set(`${ent.name}.${t.name}`, 0);
  }
  for (const a of machine.actions as any[]) {
    actionEnabled.set(a.name, 0);
    actionRefused.set(a.name, new Map());
  }
  const screenButtons: { screen: string; label: string; action: string; key: string }[] = [];
  for (const s of machine.screens as any[]) {
    for (const el of collectElements(s.elements)) {
      if (el.kind === "Button" && el.call?.callee) {
        const key = `${s.name}/${el.label}`;
        buttonEnabled.set(key, 0);
        screenButtons.push({ screen: s.name, label: el.label, action: el.call.callee, key });
      }
    }
  }

  const start = vm.initState(machine);
  visitedStates.add(vm.fingerprint(start));
  const queue: { state: any; path: TraceStep[] }[] = [{ state: start, path: [] }];
  let stepsExplored = 0;
  let truncated = false;
  let maxDepthReached = 0;

  checkStateInvariants(machine, start, [], visitedStates, findings, violatedInvariants, automatonVisits);

  while (queue.length) {
    const { state, path } = queue.shift()!;
    if (path.length >= options.depth) {
      truncated = truncated || hasMoreActions(machine, state);
      continue;
    }
    maxDepthReached = Math.max(maxDepthReached, path.length);

    for (const action of machine.actions as any[]) {
      const lists = (action.params ?? []).map((p: any) => candidatesFor(machine, state, p, options.instances));
      if (lists.some((l: unknown[]) => l.length === 0)) {
        // an action whose parameter domain is empty cannot be explored further in this state
        if (lists.length) continue;
      }
      for (const values of combos(lists)) {
        const args: Record<string, unknown> = {};
        argNames(action.params ?? []).forEach((name, i) => (args[name] = values[i]));
        stepsExplored++;
        const step: TraceStep = { action: action.name, args };
        const result = vm.attempt(machine, state, action.name, args);
        if (!result.ok) {
          const refused = actionRefused.get(action.name)!;
          refused.set(result.code, (refused.get(result.code) ?? 0) + 1);
          continue;
        }
        noteEnabled(actionEnabled, action.name, screenButtons, buttonEnabled, state);
        for (const f of result.out.fired as string[]) {
          const key = f.split(":")[0].trim();
          transitionFires.set(key, (transitionFires.get(key) ?? 0) + 1);
        }
        if (overInstanceBound(machine, result.state, options.instances)) {
          truncated = true;
          continue;
        }
        const fp = vm.fingerprint(result.state);
        if (violatedInvariants.size && visitedStates.has(fp)) continue;
        if (visitedStates.has(fp)) continue;
        visitedStates.add(fp);
        const nextPath = [...path, { action: step.action, args: { ...step.args }, note: describeOutcome(result.out) }];
        checkStateInvariants(machine, result.state, nextPath, visitedStates, findings, violatedInvariants, automatonVisits);
        countAutomaton(machine, result.state, automatonVisits);
        if (visitedStates.size >= maxStates) {
          truncated = true;
          queue.length = 0;
          break;
        }
        queue.push({ state: result.state, path: nextPath });
      }
    }
  }

  // semantic coverage findings
  for (const [key, fires] of transitionFires) {
    if (!fires) findings.push({ code: "NFE-312", severity: "warning", message: `transition ${key} is never applicable in any reachable state` });
  }
  for (const [key, visits] of automatonVisits) {
    if (!visits) findings.push({ code: "NFE-303", severity: "warning", message: `state ${key} is never reached by executing actions` });
  }
  for (const [name, count] of actionEnabled) {
    if (!count) {
      const refused = [...(actionRefused.get(name) ?? []).entries()].map(([code, n]) => `${code} x${n}`).join(", ");
      findings.push({
        code: "NFE-306",
        severity: "warning",
        message: `action ${name} is not enabled in any explored state (refusals: ${refused || "no candidates"})`,
      });
    }
  }
  for (const b of screenButtons) {
    if (!buttonEnabled.get(b.key)) {
      findings.push({
        code: "NFE-313",
        severity: "warning",
        message: `button ${JSON.stringify(b.label)} on screen ${b.screen} (action ${b.action}) is disabled in every explored state`,
      });
    }
  }
  if (truncated) {
    findings.push({
      code: "NFE-405",
      severity: "warning",
      message: `search truncated at depth ${options.depth} / ${options.instances} instances per entity; raise --depth or --instances for more coverage`,
    });
  }

  const scenarios = (machine.scenarios as any[]).map((s) => ({ scenario: s.name, pass: vm.runScenario(machine, s).pass }));
  const ok = !findings.some((f) => f.severity === "error") && scenarios.every((s) => s.pass);
  for (const s of scenarios) {
    if (!s.pass) findings.push({ code: "NFE-411", severity: "error", message: `scenario ${s.scenario} failed` });
  }

  return {
    ok,
    options,
    findings,
    coverage: {
      statesExplored: visitedStates.size,
      stepsExplored,
      truncated,
      maxDepthReached,
      automatonStates: [...automatonVisits].map(([key, visits]) => {
        const [entity, state] = key.split(".");
        return { entity, state, visits };
      }),
      transitions: [...transitionFires].map(([key, fires]) => {
        const [entity, transition] = key.split(".");
        return { entity, transition, fires };
      }),
      actions: [...actionEnabled].map(([action, enabledVisits]) => ({
        action,
        enabledVisits,
        refused: Object.fromEntries(actionRefused.get(action) ?? []),
      })),
      buttons: [...buttonEnabled].map(([key, enabledVisits]) => {
        const [screen, label] = key.split("/");
        return { screen, label, action: "", enabledVisits };
      }),
      scenarios,
    },
  };
}

function collectElements(elements: any[]): any[] {
  const out: any[] = [];
  for (const el of elements ?? []) {
    out.push(el);
    if (el.kind === "Repeat") out.push(...collectElements(el.elements));
  }
  return out;
}

function hasMoreActions(machine: Machine, state: any): boolean {
  for (const action of machine.actions as any[]) {
    const lists = (action.params ?? []).map((p: any) => candidatesFor(machine, state, p, 99));
    for (const values of combos(lists)) {
      const args: Record<string, unknown> = {};
      argNames(action.params ?? []).forEach((name, i) => (args[name] = values[i]));
      if (vm.attempt(machine, state, action.name, args).ok) return true;
    }
  }
  return false;
}

function noteEnabled(
  enabled: Map<string, number>,
  actionName: string,
  screenButtons: { screen: string; label: string; action: string; key: string }[],
  buttonEnabled: Map<string, number>,
  _state: unknown,
): void {
  enabled.set(actionName, (enabled.get(actionName) ?? 0) + 1);
  for (const b of screenButtons) if (b.action === actionName) buttonEnabled.set(b.key, (buttonEnabled.get(b.key) ?? 0) + 1);
}

function countAutomaton(machine: Machine, state: any, into: Map<string, number>): void {
  for (const ent of machine.entities as any[]) {
    if (!ent.machine) continue;
    for (const id of Object.keys(state.entities[ent.name] ?? {})) {
      const value = state.entities[ent.name][id][ent.machine.field];
      const key = `${ent.name}.${value}`;
      into.set(key, (into.get(key) ?? 0) + 1);
    }
  }
}

function describeOutcome(out: any): string {
  const bits: string[] = [];
  if (out.events.length) bits.push(`emit ${out.events.map((e: any) => e.event).join("/")}`);
  if (out.toasts.length) bits.push(`toast ${out.toasts.join("/")}`);
  if (out.fired.length) bits.push(out.fired.join(", "));
  if (out.goto) bits.push(`goto ${out.goto.screen}`);
  return bits.join(" | ");
}

function checkStateInvariants(
  machine: Machine,
  state: any,
  path: TraceStep[],
  visited: Set<string>,
  findings: Finding[],
  violated: Set<string>,
  automatonVisits: Map<string, number>,
): void {
  countAutomaton(machine, state, automatonVisits);
  for (const inv of machine.invariants as any[]) {
    let holds: unknown;
    let error: string | null = null;
    try {
      holds = vm.evalInMachine(machine, state, inv.expr);
    } catch (err) {
      holds = false;
      error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
    if (holds === true) continue;
    if (violated.has(inv.name)) continue;
    violated.add(inv.name);
    findings.push({
      code: "NFE-402",
      severity: "error",
      message: `invariant ${inv.name}${inv.note ? ` (${inv.note})` : ""} does not hold${error ? `: ${error}` : ""}`,
      trace: path.length ? path : [{ action: "<initial state>", args: {} }],
      detail: summarizeState(machine, state),
    });
  }
  void visited;
}

export function summarizeState(machine: Machine, state: any): string {
  const parts: string[] = [];
  for (const ent of machine.entities as any[]) {
    const bag = state.entities[ent.name] ?? {};
    const ids = Object.keys(bag).sort();
    parts.push(`${ent.name}=${ids.length}`);
    for (const id of ids.slice(0, 3)) {
      const row = bag[id];
      parts.push(`  ${id}: ${Object.entries(row).map(([k, v]) => `${k}=${String(v)}`).join(" ")}`);
    }
  }
  return parts.join("\n");
}
