import { CODES, DiagnosticBag } from "./diagnostics.ts";
import type * as A from "./ast.ts";

export interface Ty {
  t: string;
  name?: string;
  elem?: Ty;
  optional?: boolean;
}

const ANY: Ty = { t: "Any" };
const BOOL: Ty = { t: "Bool" };
const INT: Ty = { t: "Int" };
const DEC: Ty = { t: "Decimal" };
const TEXT: Ty = { t: "Text" };
const TIME: Ty = { t: "Time" };
const ID: Ty = { t: "ID" };
const NULLT: Ty = { t: "Null" };

const PRIMITIVES = new Set(["Text", "Int", "Decimal", "Bool", "Time", "ID", "Any"]);

interface Ctx {
  env: Env;
  d: DiagnosticBag;
  file: string;
  vars: Map<string, Ty>;
  self: Ty | null;
  returns: Ty | null;
  allowOld: boolean;
  where: string;
  actionCallsForbidden: boolean;
}

class Env {
  types = new Map<string, A.TypeDecl>();
  entities = new Map<string, A.EntityDecl>();
  actions = new Map<string, A.ActionDecl>();
  rules = new Map<string, A.RuleDecl>();
  events = new Map<string, A.EventDecl>();
  screens = new Map<string, A.ScreenDecl>();
  terms = new Map<string, A.TermDecl>();
  enumOfMember = new Map<string, string[]>();
  usedActions = new Set<string>();
  usedTerms = new Set<string>();
  usedTransitions = new Set<string>();

  static build(doc: A.Document): Env {
    const e = new Env();
    for (const t of doc.types) e.types.set(t.name, t);
    for (const x of doc.entities) e.entities.set(x.name, x);
    for (const x of doc.actions) e.actions.set(x.name, x);
    for (const x of doc.rules) e.rules.set(x.name, x);
    for (const x of doc.events) e.events.set(x.name, x);
    for (const x of doc.screens) e.screens.set(x.name, x);
    for (const x of doc.terms) e.terms.set(x.name, x);
    for (const t of doc.types) {
      if (t.members.length) for (const m of t.members) {
        const list = e.enumOfMember.get(m) ?? [];
        list.push(t.name);
        e.enumOfMember.set(m, list);
      }
    }
    return e;
  }

  isRecord(name: string): boolean {
    const t = this.types.get(name);
    return !!t && t.members.length === 0;
  }
  isEnum(name: string): boolean {
    const t = this.types.get(name);
    return !!t && t.members.length > 0;
  }
  fieldsOf(recordName: string): A.FieldDecl[] {
    return this.types.get(recordName)?.fields ?? [];
  }

  hasByName(name: string): boolean {
    return this.screens.has(name);
  }
}

export function checkDocument(doc: A.Document, d: DiagnosticBag): void {
  const env = Env.build(doc);
  const file = doc.file;

  // ---------------------------------------------------------------- app block
  if (!doc.app) {
    d.error(CODES.ENTRY_SCREEN_MISSING, "missing app declaration: every IR needs `app Name { entry: ... }`", file, doc);
  } else if (!doc.app.entry) {
    d.error(CODES.ENTRY_SCREEN_MISSING, `app ${doc.app.name} has no entry screen`, file, doc.app, "add entry: <ScreenName>");
  } else if (!env.screens.has(doc.app.entry)) {
    d.error(CODES.ENTRY_SCREEN_MISSING, `entry screen ${doc.app.entry} is not declared`, file, doc.app);
  }

  // ------------------------------------------------------- duplicate decl names
  const seen = new Map<string, { kind: string; node: A.Pos }>();
  const declare = (kind: string, name: string, node: A.Pos) => {
    const hit = seen.get(name);
    if (hit) {
      d.error(CODES.DUP_DECL, `${kind} ${JSON.stringify(name)} clashes with the earlier ${hit.kind} of the same name`, file, node,
        "names share one namespace so expressions stay unambiguous");
      return;
    }
    seen.set(name, { kind, node });
  };
  for (const x of doc.types) declare("type", x.name, x);
  for (const x of doc.entities) declare("entity", x.name, x);
  for (const x of doc.actions) declare("action", x.name, x);
  for (const x of doc.rules) declare("rule", x.name, x);
  for (const x of doc.events) declare("event", x.name, x);
  for (const x of doc.screens) declare("screen", x.name, x);
  for (const x of doc.invariants) declare("invariant", x.name, x);
  for (const x of doc.scenarios) declare("scenario", x.name, x);
  for (const x of doc.flows) declare("flow", x.name, x);

  const ctxFor = (where: string, extra: Partial<Ctx> = {}): Ctx => ({
    env,
    d,
    file,
    vars: new Map(),
    self: null,
    returns: null,
    allowOld: false,
    where,
    actionCallsForbidden: false,
    ...extra,
  });

  const checkTypeRefIn = (t: A.TypeNode, at: A.Pos): Ty => resolveType(env, d, file, t, at);

  // ---------------------------------------------------------------- types
  for (const t of doc.types) {
    for (const f of t.fields) {
      checkTypeRefIn(f.type, f);
      checkConstraints(d, file, f);
      if (f.defaultValue) {
        const got = checkExpr(ctxFor(`default of ${t.name}.${f.name}`, { vars: new Map() }), f.defaultValue);
        assignable(d, file, got, resolveType(env, d, file, f.type, f), `${t.name}.${f.name}`);
      }
    }
  }

  // --------------------------------------------------------------- entities
  for (const e of doc.entities) {
    const rec = env.types.get(e.typeName);
    if (!rec) {
      d.error(CODES.UNKNOWN_REF, `entity ${e.name}: unknown type ${JSON.stringify(e.typeName)}`, file, e);
      continue;
    }
    if (!env.isRecord(e.typeName)) {
      d.error(CODES.TYPE_MISMATCH, `entity ${e.name}: ${e.typeName} must be a record type (enum not allowed)`, file, e);
    }
    if (e.collection && !rec.fields.some((f) => f.isKey)) {
      d.error(CODES.BAD_CONSTRAINT, `entity ${e.name}: collection of ${e.typeName} needs one key field (\`key id: ID\`)`, file, e);
    }
    if (!e.machine) continue;
    const m = e.machine;
    const stateField = rec.fields.find((f) => f.name === m.field);
    if (!stateField) {
      d.error(CODES.UNKNOWN_FIELD, `${e.name}: machine drives ${JSON.stringify(m.field)} but ${e.typeName} has no such field`, file, m);
      continue;
    }
    if (!env.isEnum(stateField.type.name)) {
      d.error(CODES.TYPE_MISMATCH, `${e.name}: machine field ${m.field} must have an enum type`, file, m);
      continue;
    }
    const members = new Set(env.types.get(stateField.type.name)!.members);
    for (const s of m.states) if (!members.has(s)) {
      d.error(CODES.UNKNOWN_STATE, `${e.name}: state ${JSON.stringify(s)} is not a member of ${stateField.type.name}`, file, m);
    }
    const declared = new Set(m.states);
    for (const unused of members) if (!declared.has(unused)) {
      d.warning(CODES.UNKNOWN_STATE, `${e.name}: enum member ${JSON.stringify(unused)} of ${stateField.type.name} is not listed in states`, file, m);
    }
    if (!m.initial) d.error(CODES.NO_INITIAL_STATE, `${e.name}: machine has no initial state`, file, m);
    else if (!declared.has(m.initial)) d.error(CODES.NO_INITIAL_STATE, `${e.name}: initial state ${m.initial} is not among states`, file, m);
    const tNames = new Set<string>();
    for (const tr of m.transitions) {
      if (tNames.has(tr.name)) d.error(CODES.DUP_DECL, `${e.name}: duplicate transition ${JSON.stringify(tr.name)}`, file, tr);
      tNames.add(tr.name);
      for (const s of tr.from) if (s !== "*" && !declared.has(s)) {
        d.error(CODES.UNKNOWN_STATE, `${e.name}.${tr.name}: unknown source state ${JSON.stringify(s)}`, file, tr);
      }
      if (!declared.has(tr.to)) d.error(CODES.UNKNOWN_STATE, `${e.name}.${tr.name}: unknown target state ${JSON.stringify(tr.to)}`, file, tr);
      // inside a transition, `self` names the instance the machine move runs on
      const tctx = ctxFor(`${e.name}.${tr.name}`, {
        self: { t: "Record", name: e.typeName },
        vars: new Map<string, Ty>([["self", { t: "Record", name: e.typeName }]]),
        allowOld: true,
      });
      if (tr.guard) expectBool(d, file, checkExpr(tctx, tr.guard), `${e.name}.${tr.name} guard`);
      checkStmts(tctx, tr.effects, `${e.name}.${tr.name} effects`);
    }
    // declared-graph reachability
    const incoming = new Map<string, string[]>();
    for (const tr of m.transitions) for (const f of tr.from) {
      const list = incoming.get(f === "*" ? "*" : f) ?? [];
      list.push(tr.to);
      incoming.set(f, list);
    }
    const reachable = new Set<string>([m.initial]);
    const queue = [m.initial];
    while (queue.length) {
      const s = queue.shift()!;
      const nexts = [...(incoming.get(s) ?? []), ...(incoming.get("*") ?? [])];
      for (const n of nexts) if (!reachable.has(n)) {
        reachable.add(n);
        queue.push(n);
      }
    }
    for (const s of m.states) if (!reachable.has(s)) {
      d.warning(CODES.UNREACHABLE_STATE, `${e.name}: state ${JSON.stringify(s)} is unreachable from initial ${m.initial} in the declared transition graph`, file, m);
    }
  }

  // ------------------------------------------------------------------ rules
  for (const r of doc.rules) {
    const ctx = ctxFor(`rule ${r.name}`, {
      vars: new Map(r.params.map((p) => [p.name, resolveType(env, d, file, p.type, p)])),
      actionCallsForbidden: true,
    });
    for (const p of r.params) checkConstraints(d, file, p);
    const got = checkExpr(ctx, r.body);
    assignable(d, file, got, resolveType(env, d, file, r.returns, r), `rule ${r.name}`);
  }
  detectRuleCycles(doc, d, file);

  // ----------------------------------------------------------------- actions
  for (const a of doc.actions) {
    const vars = new Map<string, Ty>();
    for (const p of a.params) {
      vars.set(p.name, resolveType(env, d, file, p.type, p));
      checkConstraints(d, file, p);
    }
    const ctx = ctxFor(`action ${a.name}`, {
      vars,
      returns: a.returns ? resolveType(env, d, file, a.returns, a) : null,
      allowOld: true,
    });
    checkStmts(ctx, a.effects, `action ${a.name}`);
  }

  // ----------------------------------------------------------------- screens
  for (const s of doc.screens) {
    const vars = new Map<string, Ty>();
    const clash = (name: string, at: A.Pos, what: string) => {
      if (vars.has(name)) d.error(CODES.DUP_DECL, `screen ${s.name}: duplicate ${what} ${JSON.stringify(name)}`, file, at);
    };
    for (const p of s.params) {
      clash(p.name, p, "param");
      vars.set(p.name, resolveType(env, d, file, p.type, p));
    }
    for (const f of s.fields) {
      clash(f.name, f, "field");
      vars.set(f.name, resolveType(env, d, file, f.type, f));
      checkConstraints(d, file, f);
      if (f.defaultValue) assignable(d, file, checkExpr(ctxFor(`screen ${s.name}.${f.name}`, { vars: new Map(vars) }), f.defaultValue), resolveType(env, d, file, f.type, f), `${s.name}.${f.name}`);
    }
    for (const i of s.inputs) {
      clash(i.name, i, "input");
      vars.set(i.name, resolveType(env, d, file, i.type, i));
      checkConstraints(d, file, i);
    }
    for (const b of s.bindings) {
      clash(b.name, b, "binding");
      const ty = checkExpr(ctxFor(`screen ${s.name} bind ${b.name}`, { vars: new Map(vars) }), b.expr);
      vars.set(b.name, ty);
    }
    if (s.title) env.usedTerms.add(s.title);
    checkElements(env, d, file, s.elements, vars, s.name);
    for (const l of s.links) {
      if (!env.screens.has(l.screen)) d.error(CODES.UNKNOWN_REF, `screen ${s.name}: link target ${JSON.stringify(l.screen)} is not declared`, file, s);
      if (l.call) checkScreenCall(env, d, file, l.call, new Map(vars), s.name);
    }
  }

  // -------------------------------------------------------------- invariants
  for (const inv of doc.invariants) {
    const ctx = ctxFor(`invariant ${inv.name}`, { allowOld: true });
    expectBool(d, file, checkExpr(ctx, inv.expr), `invariant ${inv.name}`);
  }

  // --------------------------------------------------------------- scenarios
  for (const sc of doc.scenarios) {
    const ctx = ctxFor(`scenario ${sc.name}`, { allowOld: false });
    checkStmts(ctx, sc.given, `scenario ${sc.name} given`);
    checkStmts(ctx, sc.when, `scenario ${sc.name} when`);
    for (const t of sc.then) expectBool(d, file, checkExpr(ctx, t), `scenario ${sc.name} then-clause`);
  }

  // ------------------------------------------------------------------- flows
  for (const f of doc.flows) {
    for (const st of f.steps) {
      if (st.kind === "at" && !env.screens.has(st.ref)) d.error(CODES.UNKNOWN_REF, `flow ${f.name}: unknown screen ${JSON.stringify(st.ref)}`, file, f);
      if (st.kind === "do") {
        if (!env.actions.has(st.ref)) d.error(CODES.UNKNOWN_REF, `flow ${f.name}: unknown action ${JSON.stringify(st.ref)}`, file, f);
        else env.usedActions.add(st.ref);
      }
    }
  }

  // ------------------------------------------------------------------- terms
  const locales = doc.app?.locales ?? [];
  for (const t of doc.terms) {
    for (const loc of locales) {
      if (!(loc in t.texts)) d.warning(CODES.MISSING_TERM, `term ${JSON.stringify(t.name)} has no text for locale ${JSON.stringify(loc)}`, file, t);
    }
  }
  for (const key of env.usedTerms) if (!env.terms.has(key)) d.error(CODES.MISSING_TERM, `unknown term key ${JSON.stringify(key)}`, file, doc);

  // ----------------------------------------------------- unused / unreachable
  for (const a of doc.actions) if (!env.usedActions.has(a.name)) {
    d.warning(CODES.UNUSED_ACTION, `action ${a.name} is never used by a screen, flow or another action`, file, a, "wire it into a screen button or delete it");
  }
  const navTargets = new Set<string>(doc.app?.entry ? [doc.app.entry] : []);
  // explicit navigation intent: screen links plus every `goto <Screen>` inside actions
  for (const a of doc.actions) for (const st of a.effects) if (st.kind === "Goto") navTargets.add(st.screen);
  const queue = [...navTargets];
  while (queue.length) {
    const name = queue.shift()!;
    const scr = doc.screens.find((s) => s.name === name);
    if (!scr) continue;
    for (const l of scr.links) if (!navTargets.has(l.screen)) {
      navTargets.add(l.screen);
      queue.push(l.screen);
    }
  }
  for (const s of doc.screens) if (!navTargets.has(s.name)) {
    d.warning(CODES.SCREEN_NOT_REACHABLE, `screen ${s.name} is not reachable from the entry screen`, file, s);
  }
}

// -------------------------------------------------------------------- helpers
function resolveType(env: Env, d: DiagnosticBag, file: string, t: A.TypeNode, at: A.Pos): Ty {
  let base: Ty;
  if (PRIMITIVES.has(t.name)) base = { t: t.name };
  else if (env.isEnum(t.name)) base = { t: "Enum", name: t.name };
  else if (env.types.has(t.name)) base = { t: "Record", name: t.name };
  else {
    d.error(CODES.UNKNOWN_REF, `unknown type ${JSON.stringify(t.name)}`, file, at, "declare it with `type` or use Text/Int/Decimal/Bool/Time/ID");
    base = ANY;
  }
  if (t.array) base = { t: "List", elem: base };
  if (t.optional) base = { ...base, optional: true };
  return base;
}

function assignable(d: DiagnosticBag, file: string, from: Ty, to: Ty, where: string): boolean {
  if (to.t === "Any" || from.t === "Any") return true;
  if (from.t === "Null") {
    if (to.optional || to.t === "Any") return true;
    d.error(CODES.TYPE_MISMATCH, `${where}: null is not allowed because the target is not optional`, file, { line: 0, column: 0 });
    return false;
  }
  if (to.t === "List" || from.t === "List") {
    if (to.t !== "List" || from.t !== "List") {
      d.error(CODES.TYPE_MISMATCH, `${where}: expected ${render(to)} but got ${render(from)}`, file, { line: 0, column: 0 });
      return false;
    }
    return assignable(d, file, from.elem ?? ANY, to.elem ?? ANY, where);
  }
  if (from.t === to.t) {
    if ((to.t === "Enum" || to.t === "Record") && to.name !== from.name) {
      d.error(CODES.TYPE_MISMATCH, `${where}: expected ${render(to)} but got ${render(from)}`, file, { line: 0, column: 0 });
      return false;
    }
    return true;
  }
  if (to.t === "Decimal" && from.t === "Int") return true;
  if ((to.t === "Text" && from.t === "ID") || (to.t === "ID" && from.t === "Text")) return true;
  if (to.optional && from.t !== "Null") return assignable(d, file, from, { ...to, optional: false }, where);
  d.error(CODES.TYPE_MISMATCH, `${where}: expected ${render(to)} but got ${render(from)}`, file, { line: 0, column: 0 });
  return false;
}

function render(t: Ty): string {
  const inner = t.t === "List" ? `${render(t.elem ?? ANY)}[]` : t.t === "Enum" || t.t === "Record" ? `${t.t} ${t.name ?? ""}`.trim() : t.t;
  return t.optional ? `${inner}?` : inner;
}

function expectBool(d: DiagnosticBag, file: string, ty: Ty, where: string): void {
  if (ty.t !== "Bool" && ty.t !== "Any") {
    d.error(CODES.TYPE_MISMATCH, `${where}: expected a Boolean condition but got ${render(ty)}`, file, { line: 0, column: 0 });
  }
}

// arity: -1 means variadic; `bounds` marks constraints whose single argument must be a literal range
const CONSTRAINTS: Record<string, number> = { len: 1, range: 1, matches: 1, oneOf: -1, nonEmpty: 0 };
const BOUNDS_CONSTRAINTS = new Set(["len", "range"]);

function checkConstraints(d: DiagnosticBag, file: string, f: A.FieldDecl): void {
  for (const c of f.constraints) {
    if (!(c.name in CONSTRAINTS)) {
      d.error(CODES.BAD_CONSTRAINT, `unknown constraint @${c.name} on ${f.name}`, file, c, `known constraints: ${Object.keys(CONSTRAINTS).map((k) => "@" + k).join(", ")}`);
      continue;
    }
    const want = CONSTRAINTS[c.name];
    if (want >= 0 && c.args.length !== want) {
      d.error(CODES.BAD_CONSTRAINT, `@${c.name} on ${f.name} takes ${want} argument(s), got ${c.args.length}`, file, c);
      continue;
    }
    if (BOUNDS_CONSTRAINTS.has(c.name)) {
      const a = c.args[0];
      if (!a || a.kind !== "Range" || a.from.kind !== "Lit" || a.to.kind !== "Lit") {
        d.error(CODES.BAD_CONSTRAINT, `@${c.name} on ${f.name} needs a literal range like @${c.name}(1..80)`, file, c);
      } else if (Number(a.from.value) > Number(a.to.value)) {
        d.error(CODES.BAD_CONSTRAINT, `@${c.name} on ${f.name}: lower bound exceeds upper bound`, file, c);
      }
    }
  }
}

function detectRuleCycles(doc: A.Document, d: DiagnosticBag, file: string): void {
  const graph = new Map<string, Set<string>>();
  const ruleNames = new Set(doc.rules.map((r) => r.name));
  const collect = (node: unknown, into: Set<string>) => {
    if (Array.isArray(node)) return node.forEach((n) => collect(n, into));
    if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      if (o.kind === "Call" && typeof o.callee === "string" && ruleNames.has(o.callee)) into.add(o.callee);
      Object.values(o).forEach((v) => collect(v, into));
    }
  };
  for (const r of doc.rules) {
    const deps = new Set<string>();
    collect(r.body, deps);
    graph.set(r.name, deps);
  }
  const state = new Map<string, number>();
  const walk = (name: string, chain: string[]) => {
    if (state.get(name) === 1) {
      d.error(CODES.CYCLIC_RULE, `rule ${name} is recursive: ${[...chain, name].join(" -> ")}`, file, { line: 0, column: 0 });
      return;
    }
    if (state.get(name) === 2) return;
    state.set(name, 1);
    for (const dep of graph.get(name) ?? []) walk(dep, [...chain, name]);
    state.set(name, 2);
  };
  for (const name of graph.keys()) walk(name, []);
}

// ---------------------------------------------------------- expression checks
function resolveTypeShallow(env: Env, t: A.TypeNode): Ty {
  let base: Ty;
  if (PRIMITIVES.has(t.name)) base = { t: t.name };
  else if (env.isEnum(t.name)) base = { t: "Enum", name: t.name };
  else if (env.types.has(t.name)) base = { t: "Record", name: t.name };
  else base = ANY;
  if (t.array) base = { t: "List", elem: base };
  if (t.optional) base = { ...base, optional: true };
  return base;
}

function isNumeric(t: Ty): boolean {
  return t.t === "Int" || t.t === "Decimal" || t.t === "Time" || t.t === "Any";
}

function roughlyComparable(a: Ty, b: Ty): boolean {
  if (a.t === "Any" || b.t === "Any" || a.t === "Null" || b.t === "Null") return true;
  if (a.t === "List" || b.t === "List") return a.t === b.t && roughlyComparable(a.elem ?? ANY, b.elem ?? ANY);
  if ((a.t === "Text" && b.t === "ID") || (a.t === "ID" && b.t === "Text")) return true;
  if (isNumeric(a) && isNumeric(b)) return true;
  if (a.t === "Enum" && b.t === "Enum") return true;
  return a.t === b.t;
}

const AGGREGATE_SIGS: Record<string, { arg: number; result: "bool" | "num" | "any" }> = {
  all: { arg: 1, result: "bool" },
  any: { arg: 1, result: "bool" },
  count: { arg: 1, result: "bool" },
  sum: { arg: 1, result: "num" },
  filter: { arg: 1, result: "bool" },
  map: { arg: 1, result: "any" },
  sorted: { arg: 1, result: "any" },
  min: { arg: 1, result: "any" },
  max: { arg: 1, result: "any" },
};

function aggregateReturn(callee: string, elem: Ty): Ty {
  switch (callee) {
    case "all":
    case "any":
      return BOOL;
    case "count":
      return INT;
    case "sum":
      return DEC;
    case "filter":
    case "sorted":
      return { t: "List", elem };
    case "map":
      return { t: "List", elem: ANY };
    default:
      return elem;
  }
}

function checkExpr(ctx: Ctx, e: A.Expr): Ty {
  switch (e.kind) {
    case "Lit":
      if (e.lit === "text") return TEXT;
      if (e.lit === "num") return typeof e.value === "number" && Number.isInteger(e.value) ? INT : DEC;
      if (e.lit === "bool") return BOOL;
      return NULLT;
    case "Ident": {
      if (ctx.vars.has(e.name)) return ctx.vars.get(e.name)!;
      const ent = ctx.env.entities.get(e.name);
      if (ent) {
        const elem: Ty = { t: "Record", name: ent.typeName };
        return ent.collection ? { t: "List", elem } : elem;
      }
      const members = ctx.env.enumOfMember.get(e.name);
      if (members?.length === 1) return { t: "Enum", name: members[0] };
      if (members && members.length > 1) {
        ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: enum member ${JSON.stringify(e.name)} is ambiguous across ${members.join(", ")} (enum members must be globally unique)`, ctx.file, e);
        return ANY;
      }
      const rule = ctx.env.rules.get(e.name);
      if (rule && rule.params.length === 0) return resolveTypeShallow(ctx.env, rule.returns);
      ctx.d.error(CODES.UNKNOWN_REF, `${ctx.where}: unknown name ${JSON.stringify(e.name)}`, ctx.file, e,
        "expected a variable in scope, an entity, an enum member or a zero-argument rule");
      return ANY;
    }
    case "Old": {
      if (!ctx.allowOld) {
        ctx.d.error(CODES.UNSUPPORTED, `${ctx.where}: old(...) is only allowed in invariants, action postconditions and transition guards`, ctx.file, e);
        return ANY;
      }
      return checkExpr(ctx, e.operand);
    }
    case "Member": {
      const base = checkExpr(ctx, e.object);
      if (base.t === "List" && e.name === "size") return INT;
      if (base.t === "Record" && base.name) {
        const f = ctx.env.fieldsOf(base.name).find((x) => x.name === e.name);
        if (!f) {
          ctx.d.error(CODES.UNKNOWN_FIELD, `${ctx.where}: ${base.name} has no field ${JSON.stringify(e.name)}`, ctx.file, e);
          return ANY;
        }
        return resolveTypeShallow(ctx.env, f.type);
      }
      if (base.t === "Any" || base.t === "List" || base.t === "ID" || base.t === "Text") return ANY;
      ctx.d.error(CODES.UNKNOWN_FIELD, `${ctx.where}: cannot read .${e.name} from ${render(base)}`, ctx.file, e);
      return ANY;
    }
    case "Index": {
      const base = checkExpr(ctx, e.object);
      checkExpr(ctx, e.index);
      return base.t === "List" ? base.elem ?? ANY : ANY;
    }
    case "MethodCall": {
      const base = checkExpr(ctx, e.object);
      for (const a of e.args) if (a.value.kind !== "Lambda") checkExpr(ctx, a.value);
      if (base.t === "List" || base.t === "Any") {
        if (e.name === "contains") return BOOL;
        if (e.name === "indexOf") return INT;
        if (e.name === "size") return INT;
      }
      ctx.d.error(CODES.UNSUPPORTED, `${ctx.where}: unsupported method .${e.name}() on ${render(base)}`, ctx.file, e);
      return ANY;
    }
    case "New": {
      if (!ctx.env.isRecord(e.typeName)) {
        ctx.d.error(CODES.UNKNOWN_REF, `${ctx.where}: ${JSON.stringify(e.typeName)} is not a record type`, ctx.file, e);
        return ANY;
      }
      const fields = ctx.env.fieldsOf(e.typeName);
      const given = new Set<string>();
      for (const a of e.args) {
        if (!a.name) {
          ctx.d.error(CODES.ARITY, `${ctx.where}: new ${e.typeName}(...) needs named arguments (field = value)`, ctx.file, e);
          continue;
        }
        const f = fields.find((x) => x.name === a.name);
        if (!f) {
          ctx.d.error(CODES.UNKNOWN_FIELD, `${ctx.where}: ${e.typeName} has no field ${JSON.stringify(a.name)}`, ctx.file, a.value);
          continue;
        }
        given.add(a.name);
        assignable(ctx.d, ctx.file, checkExpr(ctx, a.value), resolveTypeShallow(ctx.env, f.type), `${e.typeName}.${a.name}`);
      }
      for (const f of fields) {
        if (given.has(f.name) || f.defaultValue || f.type.optional) continue;
        ctx.d.error(CODES.ARITY, `${ctx.where}: new ${e.typeName}(...) is missing required field ${JSON.stringify(f.name)}`, ctx.file, e);
      }
      return { t: "Record", name: e.typeName };
    }
    case "Unary": {
      const ty = checkExpr(ctx, e.operand);
      if (e.op === "!") {
        expectBool(ctx.d, ctx.file, ty, `${ctx.where}: operand of not`);
        return BOOL;
      }
      if (!isNumeric(ty)) ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: cannot negate ${render(ty)}`, ctx.file, e);
      return ty;
    }
    case "Binary":
      return checkBinary(ctx, e);
    case "Ternary": {
      expectBool(ctx.d, ctx.file, checkExpr(ctx, e.cond), `${ctx.where}: condition`);
      const a = checkExpr(ctx, e.yes);
      const b = checkExpr(ctx, e.no);
      if (a.t !== "Any" && b.t !== "Any" && a.t !== b.t) {
        ctx.d.warning(CODES.TYPE_MISMATCH, `${ctx.where}: branches disagree (${render(a)} vs ${render(b)})`, ctx.file, e);
      }
      return a;
    }
    case "Lambda":
      ctx.d.error(CODES.UNSUPPORTED, `${ctx.where}: a lambda is only allowed as an aggregate argument`, ctx.file, e);
      return ANY;
    case "Range":
      ctx.d.error(CODES.BAD_CONSTRAINT, `${ctx.where}: ranges belong to constraints such as @range or @len`, ctx.file, e);
      return ANY;
    case "Call":
      return checkCallExpr(ctx, e.callee, e.args);
    default:
      return ANY;
  }
}

function checkBinary(ctx: Ctx, e: A.Expr & { kind: "Binary" }): Ty {
  const { op } = e;
  if (op === "&&" || op === "||") {
    expectBool(ctx.d, ctx.file, checkExpr(ctx, e.left), `${ctx.where}: left of ${op}`);
    expectBool(ctx.d, ctx.file, checkExpr(ctx, e.right), `${ctx.where}: right of ${op}`);
    return BOOL;
  }
  if (op === "=>") {
    expectBool(ctx.d, ctx.file, checkExpr(ctx, e.left), `${ctx.where}: premise of =>`);
    expectBool(ctx.d, ctx.file, checkExpr(ctx, e.right), `${ctx.where}: conclusion of =>`);
    return BOOL;
  }
  const l = checkExpr(ctx, e.left);
  const r = checkExpr(ctx, e.right);
  if (op === "==" || op === "!=") {
    if (!roughlyComparable(l, r)) ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: cannot compare ${render(l)} with ${render(r)}`, ctx.file, e);
    return BOOL;
  }
  if (["<", "<=", ">", ">="].includes(op)) {
    if (!(isNumeric(l) && isNumeric(r)) && l.t !== r.t) {
      ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: cannot order ${render(l)} against ${render(r)}`, ctx.file, e);
    }
    return BOOL;
  }
  if (op === "+") {
    if (l.t === "Text" || r.t === "Text") return TEXT;
    if (!isNumeric(l) || !isNumeric(r)) ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: cannot add ${render(l)} and ${render(r)}`, ctx.file, e);
    return l.t === "Decimal" || r.t === "Decimal" ? DEC : INT;
  }
  if (["-", "*", "/", "%"].includes(op)) {
    if (!isNumeric(l) || !isNumeric(r)) {
      ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: arithmetic needs numbers, got ${render(l)} ${op} ${render(r)}`, ctx.file, e);
    }
    return l.t === "Decimal" || r.t === "Decimal" ? DEC : INT;
  }
  return ANY;
}

function checkCallExpr(ctx: Ctx, callee: string, args: A.NamedArg[]): Ty {
  if (callee in AGGREGATE_SIGS) {
    const sig = AGGREGATE_SIGS[callee];
    if (!args.length) {
      ctx.d.error(CODES.ARITY, `${ctx.where}: ${callee}(list, predicate) needs arguments`, ctx.file, e0());
      return ANY;
    }
    const src = checkExpr(ctx, args[0].value);
    const elem = src.t === "List" ? src.elem ?? ANY : src;
    if (src.t !== "List" && src.t !== "Any") {
      ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: ${callee}() works on lists, got ${render(src)}`, ctx.file, args[0].value);
    }
    const predNode = args[sig.arg]?.value;
    if (!predNode) {
      if (["count", "sum", "min", "max", "sorted"].includes(callee)) return aggregateReturn(callee, elem);
      ctx.d.error(CODES.ARITY, `${ctx.where}: ${callee}() needs a predicate`, ctx.file, args[0].value);
      return BOOL;
    }
    if (predNode.kind === "Lambda") {
      const child: Ctx = { ...ctx, vars: new Map(ctx.vars) };
      predNode.params.forEach((p, i) => child.vars.set(p, i === 0 ? elem : ANY));
      const bodyTy = checkExpr(child, predNode.body);
      if (sig.result === "bool") expectBool(ctx.d, ctx.file, bodyTy, `${ctx.where}: ${callee}() predicate`);
      if (sig.result === "num" && !isNumeric(bodyTy)) {
        ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: ${callee}() needs numbers, predicate yields ${render(bodyTy)}`, ctx.file, predNode.body);
      }
    } else {
      const t = checkExpr(ctx, predNode);
      if (sig.result === "bool") expectBool(ctx.d, ctx.file, t, `${ctx.where}: ${callee}() predicate`);
      if (sig.result === "num" && !isNumeric(t)) ctx.d.error(CODES.TYPE_MISMATCH, `${ctx.where}: ${callee}() needs numbers, got ${render(t)}`, ctx.file, predNode);
    }
    return aggregateReturn(callee, elem);
  }

  switch (callee) {
    case "now":
      return TIME;
    case "freshId":
      return ID;
    case "strLen":
    case "size":
      return INT;
    case "concat":
      for (const a of args) checkExpr(ctx, a.value);
      return TEXT;
    case "lower":
    case "upper":
    case "trim":
      for (const a of args) checkExpr(ctx, a.value);
      return TEXT;
    case "contains":
      for (const a of args) checkExpr(ctx, a.value);
      return BOOL;
    case "floor":
    case "round":
    case "abs":
      for (const a of args) checkExpr(ctx, a.value);
      return DEC;
    case "lookup": {
      if (args.length !== 2) {
        ctx.d.error(CODES.ARITY, `${ctx.where}: lookup(list, key) takes 2 arguments`, ctx.file, e0());
        return ANY;
      }
      const src = checkExpr(ctx, args[0].value);
      checkExpr(ctx, args[1].value);
      return src.t === "List" ? src.elem ?? ANY : ANY;
    }
    default:
      break;
  }

  const rule = ctx.env.rules.get(callee);
  if (rule) {
    checkArgsAgainst(ctx, `rule ${callee}`, rule.params, args);
    return resolveTypeShallow(ctx.env, rule.returns);
  }
  if (ctx.env.actions.has(callee)) {
    if (ctx.actionCallsForbidden) {
      ctx.d.error(CODES.UNSUPPORTED, `${ctx.where}: action ${callee}() changes state, so it cannot appear inside ${ctx.env.rules.has(callee) ? "a rule" : "a pure context"}`, ctx.file, e0(),
        "rules, screen fields and screen bindings must stay side-effect free");
      return ANY;
    }
    ctx.env.usedActions.add(callee);
    const act = ctx.env.actions.get(callee)!;
    checkArgsAgainst({ ...ctx, where: `${ctx.where}: ${callee}()` }, `action ${callee}`, act.params, args);
    return act.returns ? resolveTypeShallow(ctx.env, act.returns) : NULLT;
  }
  ctx.d.error(CODES.UNKNOWN_REF, `${ctx.where}: unknown function or rule ${JSON.stringify(callee)}`, ctx.file, e0());
  return ANY;
}

function e0(): A.Pos {
  return { line: 0, column: 0 };
}

function checkArgsAgainst(ctx: Ctx, what: string, params: A.FieldDecl[], args: A.NamedArg[]): void {
  const named = args.filter((a) => a.name);
  const positional = args.filter((a) => !a.name);
  if (positional.length && named.length) {
    ctx.d.error(CODES.ARITY, `${ctx.where}: cannot mix named and positional arguments`, ctx.file, e0());
  }
  if (args.length > params.length) {
    ctx.d.error(CODES.ARITY, `${ctx.where}: got ${args.length} argument(s), expected at most ${params.length}`, ctx.file, e0());
  }
  if (positional.length === args.length && positional.length) {
    positional.forEach((a, i) => {
      const p = params[i];
      if (!p) return;
      assignable(ctx.d, ctx.file, checkExpr(ctx, a.value), resolveTypeShallow(ctx.env, p.type), `${what}: ${p.name}`);
    });
    return;
  }
  const given = new Set<string>();
  for (const a of named) {
    const p = params.find((x) => x.name === a.name);
    if (!p) {
      ctx.d.error(CODES.UNKNOWN_FIELD, `${ctx.where}: no parameter named ${JSON.stringify(a.name)}`, ctx.file, a.value);
      continue;
    }
    given.add(p.name);
    assignable(ctx.d, ctx.file, checkExpr(ctx, a.value), resolveTypeShallow(ctx.env, p.type), `${what}: ${p.name}`);
  }
  for (const p of params) {
    if (given.has(p.name) || p.defaultValue || p.type.optional) continue;
    ctx.d.error(CODES.ARITY, `${ctx.where}: missing argument ${JSON.stringify(p.name)}`, ctx.file, e0());
  }
}

// ------------------------------------------------------------- statement checks
function checkStmts(ctx: Ctx, stmts: A.Stmt[], owner: string): void {
  for (const st of stmts) checkStmt(ctx, st, owner);
}

function checkStmt(ctx: Ctx, st: A.Stmt, owner: string): void {
  switch (st.kind) {
    case "Let": {
      ctx.vars.set(st.name, checkExpr(ctx, st.expr));
      return;
    }
    case "Create": {
      const ent = ctx.env.entities.get(st.entity);
      if (!ent) {
        ctx.d.error(CODES.UNKNOWN_REF, `${owner}: create refers to unknown entity ${JSON.stringify(st.entity)}`, ctx.file, st);
        return;
      }
      if (!ent.collection) ctx.d.error(CODES.TYPE_MISMATCH, `${owner}: entity ${st.entity} is not a collection`, ctx.file, st);
      const got = checkExpr(ctx, st.expr);
      if (got.t !== "Any" && !(got.t === "Record" && got.name === ent.typeName)) {
        ctx.d.error(CODES.TYPE_MISMATCH, `${owner}: create ${st.entity} expects ${ent.typeName}, got ${render(got)}`, ctx.file, st);
      }
      return;
    }
    case "Remove": {
      const got = checkExpr(ctx, st.target);
      const elem = got.t === "List" ? got.elem ?? ANY : got;
      if (elem.t !== "Any" && elem.t !== "Record") ctx.d.error(CODES.TYPE_MISMATCH, `${owner}: remove expects entity instance(s), got ${render(got)}`, ctx.file, st);
      return;
    }
    case "Set": {
      if (st.path.kind !== "Member") {
        ctx.d.error(CODES.UNSUPPORTED, `${owner}: set needs a field path like self.done = ...`, ctx.file, st);
        return;
      }
      const base = checkExpr(ctx, st.path.object);
      const valueTy = checkExpr(ctx, st.expr);
      if (base.t === "Record" && base.name) {
        const f = ctx.env.fieldsOf(base.name).find((x) => x.name === st.path!.name);
        if (!f) {
          ctx.d.error(CODES.UNKNOWN_FIELD, `${owner}: ${base.name} has no field ${JSON.stringify((st.path as A.Expr & { kind: "Member" }).name)}`, ctx.file, st);
          return;
        }
        if (f.isReadonly || f.isKey) {
          ctx.d.error(CODES.IMMUTABLE_KEY, `${owner}: ${base.name}.${f.name} is ${f.isKey ? "a key" : "readonly"} and cannot be assigned`, ctx.file, st);
        }
        assignable(ctx.d, ctx.file, valueTy, resolveTypeShallow(ctx.env, f.type), `${owner}: ${base.name}.${f.name}`);
        return;
      }
      if (base.t !== "Any") ctx.d.error(CODES.TYPE_MISMATCH, `${owner}: cannot assign to ${render(base)}`, ctx.file, st);
      return;
    }
    case "Fire": {
      const ent = ctx.env.entities.get(st.entity);
      if (!ent) {
        ctx.d.error(CODES.UNKNOWN_REF, `${owner}: fire on unknown entity ${JSON.stringify(st.entity)}`, ctx.file, st);
        return;
      }
      if (!ent.machine) {
        ctx.d.error(CODES.UNKNOWN_STATE, `${owner}: entity ${st.entity} declares no machine`, ctx.file, st);
        return;
      }
      const tr = ent.machine.transitions.find((t) => t.name === st.transition);
      if (!tr) {
        ctx.d.error(CODES.UNKNOWN_STATE, `${owner}: ${st.entity} has no transition ${JSON.stringify(st.transition)}`, ctx.file, st);
        return;
      }
      ctx.env.usedTransitions.add(`${st.entity}.${st.transition}`);
      const target = checkExpr(ctx, st.target);
      assignable(ctx.d, ctx.file, target, { t: "Record", name: ent.typeName }, `${owner}: fire ${st.entity}.${st.transition}`);
      return;
    }
    case "Emit": {
      const ev = ctx.env.events.get(st.event);
      if (!ev) {
        ctx.d.error(CODES.UNHANDLED_EVENT, `${owner}: event ${JSON.stringify(st.event)} is not declared`, ctx.file, st);
        return;
      }
      checkArgsAgainst({ ...ctx, where: `${owner}: emit ${st.event}` }, `event ${st.event}`, ev.fields, st.args);
      return;
    }
    case "Toast": {
      ctx.env.usedTerms.add(st.termKey);
      return;
    }
    case "Goto": {
      if (!ctx.env.screens.has(st.screen)) {
        ctx.d.error(CODES.UNKNOWN_REF, `${owner}: goto unknown screen ${JSON.stringify(st.screen)}`, ctx.file, st);
        return;
      }
      const params = ctx.env.screens.get(st.screen)!.params;
      if (st.args.length && !params.length) {
        ctx.d.error(CODES.ARITY, `${owner}: screen ${st.screen} takes no parameters`, ctx.file, st);
      }
      checkArgsAgainst({ ...ctx, where: `${owner}: goto ${st.screen}` }, `screen ${st.screen} params`, params, st.args);
      return;
    }
    case "Assert": {
      expectBool(ctx.d, ctx.file, checkExpr(ctx, st.expr), `${owner}: assert`);
      return;
    }
    case "Requires": {
      expectBool(ctx.d, ctx.file, checkExpr(ctx, st.expr), st.note ? `${owner}: requires (${st.note})` : `${owner}: requires`);
      return;
    }
    case "Return": {
      const got = checkExpr(ctx, st.expr);
      if (!ctx.returns) ctx.d.error(CODES.UNSUPPORTED, `${owner}: return used without a \`returns\` clause`, ctx.file, st);
      else assignable(ctx.d, ctx.file, got, ctx.returns, `${owner}: return`);
      return;
    }
    case "If": {
      expectBool(ctx.d, ctx.file, checkExpr(ctx, st.cond), `${owner}: if condition`);
      const branch = (stmts: A.Stmt[]) => {
        const child: Ctx = { ...ctx, vars: new Map(ctx.vars) };
        checkStmts(child, stmts, owner);
      };
      branch(st.then);
      branch(st.else);
      return;
    }
    case "Each": {
      const src = checkExpr(ctx, st.source);
      const child: Ctx = { ...ctx, vars: new Map(ctx.vars) };
      child.vars.set(st.varName, src.t === "List" ? src.elem ?? ANY : ANY);
      if (st.where) expectBool(ctx.d, ctx.file, checkExpr(child, st.where), `${owner}: repeat where`);
      checkStmts(child, st.body, owner);
      return;
    }
    case "CallStmt": {
      checkActionCall(ctx, st.callee, st.args, owner);
      return;
    }
    default:
      return;
  }
}

function checkActionCall(ctx: Ctx, callee: string, args: A.NamedArg[], owner: string): void {
  const action = ctx.env.actions.get(callee);
  if (!action) {
    if (ctx.env.rules.has(callee)) {
      ctx.d.error(CODES.ARITY, `${owner}: ${callee} is a rule; call it inside an expression instead of as a statement`, ctx.file, { line: 0, column: 0 });
    } else {
      ctx.d.error(CODES.UNKNOWN_REF, `${owner}: unknown action ${JSON.stringify(callee)}`, ctx.file, { line: 0, column: 0 });
    }
    return;
  }
  ctx.env.usedActions.add(callee);
  checkArgsAgainst({ ...ctx, where: `${owner}: ${callee}()` }, `action ${callee}`, action.params, args);
}

// ---------------------------------------------------------------- screen bits
function checkElements(env: Env, d: DiagnosticBag, file: string, elements: A.ScreenElement[], vars: Map<string, Ty>, screen: string): void {
  const ctx = (extra: Partial<Ctx> = {}): Ctx => ({
    env,
    d,
    file,
    vars: new Map(vars),
    self: null,
    returns: null,
    allowOld: false,
    where: `screen ${screen}`,
    actionCallsForbidden: true,
    ...extra,
  });
  for (const el of elements) {
    if (el.kind === "Show") {
      if (el.expr) checkExpr(ctx(), el.expr);
      continue;
    }
    if (el.kind === "Button") {
      if (el.label) env.usedTerms.add(el.label);
      if (el.call) checkScreenCall(env, d, file, el.call, vars, screen);
      continue;
    }
    if (el.kind === "Repeat") {
      const c = ctx();
      const src = checkExpr(c, el.source!);
      c.vars.set(el.varName!, src.t === "List" ? src.elem ?? ANY : ANY);
      vars.set(el.varName!, src.t === "List" ? src.elem ?? ANY : ANY);
      checkElements(env, d, file, el.elements ?? [], vars, screen);
      continue;
    }
    if (el.kind === "Link") {
      if (!env.screens.has(el.screen!)) d.error(CODES.UNKNOWN_REF, `screen ${screen}: link target ${JSON.stringify(el.screen)} is not declared`, file, el);
      if (el.call) checkScreenCall(env, d, file, el.call, vars, screen);
    }
  }
}

function checkScreenCall(env: Env, d: DiagnosticBag, file: string, call: A.CallShape, vars: Map<string, Ty>, screen: string): void {
  const ctx: Ctx = {
    env,
    d,
    file,
    vars: new Map(vars),
    self: null,
    returns: null,
    allowOld: false,
    where: `screen ${screen}: ${call.callee}`,
    actionCallsForbidden: true,
  };
  const action = env.actions.get(call.callee);
  if (!action) {
    d.error(CODES.UNKNOWN_REF, `screen ${screen}: button calls unknown action ${JSON.stringify(call.callee)}`, file, { line: 0, column: 0 });
    return;
  }
  env.usedActions.add(call.callee);
  checkArgsAgainst(ctx, `screen ${screen}: ${call.callee}`, action.params, call.args);
}
