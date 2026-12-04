/**
 * MIRA Machine VM (spec 0.1) - plain ESM JavaScript, no dependencies.
 *
 * This file is the ONE executable definition of MIRA's operational semantics.
 * It is imported by the CLI (checking, simulation, verification) AND inlined verbatim into
 * generated web/android/ios runtimes, so IR interpretation and platform code cannot drift apart.
 * Keep it dependency-free and side-effect free (pure state transitions).
 */

export const MACHINE_SPEC = "0.1";

/** Reference to a stored entity instance. */
export class Ref {
  constructor(entity, id) {
    this.k = "ref";
    this.entity = entity;
    this.id = id;
  }
}

/** Detached record created by `new` before it is inserted into an entity. */
export class Record2 {
  constructor(typeName, fields) {
    this.k = "record";
    this.type = typeName;
    this.fields = fields;
  }
}

export class VmError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "VmError";
  }
}

const AGGREGATES = new Set([
  "all", "any", "count", "sum", "filter", "map", "sorted", "lookup", "concat", "strLen", "lower", "upper",
  "trim", "floor", "round", "abs", "now", "freshId", "min", "max", "size", "indexOf", "hasPrefix", "contains",
]);

export function isRef(v) {
  return v instanceof Ref;
}

function isList(v) {
  return Array.isArray(v);
}

function sortedIds(state, entity) {
  return Object.keys(state.entities[entity] || {}).sort();
}

function listOf(state, entity) {
  return sortedIds(state, entity).map((id) => new Ref(entity, id));
}

export function initState(machine) {
  const state = { entities: {}, clock: 0, ids: 0 };
  for (const e of machine.entities) state.entities[e.name] = {};
  return state;
}

export function cloneState(state) {
  const out = { entities: {}, clock: state.clock, ids: state.ids };
  for (const name of Object.keys(state.entities)) {
    out.entities[name] = {};
    for (const id of Object.keys(state.entities[name])) {
      out.entities[name][id] = structuredClone(state.entities[name][id]);
    }
  }
  return out;
}

function refKey(v) {
  if (isRef(v)) return `${v.entity}/${String(v.id)}`;
  if (v === null || v === undefined) return "null";
  if (typeof v === "object") return `rec:${JSON.stringify(v.fields ?? v)}`;
  return `${typeof v}:${String(v)}`;
}

/** Deterministic fingerprint of a state; used by the bounded model checker. */
export function fingerprint(state) {
  const parts = [];
  for (const name of Object.keys(state.entities).sort()) {
    const bag = state.entities[name];
    const rows = Object.keys(bag).sort().map((id) => `${id}:{${Object.keys(bag[id]).sort().map((f) => `${f}=${scalarOf(bag[id][f])}`).join(",")}}`);
    parts.push(`${name}[${rows.join("|")}]`);
  }
  parts.push(`clock=${state.clock}`);
  parts.push(`ids=${state.ids}`);
  return parts.join(";");
}

function scalarOf(v) {
  if (isRef(v)) return String(v.id);
  if (Array.isArray(v)) return v.map(scalarOf).join("+");
  if (v && typeof v === "object") return JSON.stringify(v.fields ?? v);
  return String(v);
}

// ------------------------------------------------------------------ evaluation
class Ctx {
  constructor(machine, state, opts = {}) {
    this.m = machine;
    this.state = state;
    this.scope = opts.scope || {};
    this.old = opts.old ?? null;
    this.step = opts.step ?? null; // effect sink for action application
    this.out = opts.out ?? null; // observable-output accumulator of the enclosing step
    this.nested = opts.nested ?? 0;
  }
  withScope(extra) {
    return new Ctx(this.m, this.state, {
      scope: { ...this.scope, ...extra },
      old: this.old,
      step: this.step,
      out: this.out,
      nested: this.nested + 1,
    });
  }
  withState(state) {
    const c = new Ctx(this.m, state, { scope: this.scope, old: this.old, step: this.step, out: this.out, nested: this.nested });
    return c;
  }
}

function entityTypeOfMachine(m, entityName) {
  const e = m.entities.find((x) => x.name === entityName);
  return e ? e.type : null;
}

function fieldOf(m, typeName, name) {
  const t = m.types.find((x) => x.name === typeName);
  if (!t || t.kind !== "record") return null;
  return t.fields.find((f) => f.name === name) || null;
}

function machineOf(m, typeName, fieldName) {
  for (const e of m.entities) {
    if (e.type === typeName && e.machine && e.machine.field === fieldName) return { entity: e, machine: e.machine };
  }
  return null;
}

function boundValue(node) {
  if (node && node.kind === "Lit" && typeof node.value === "number") return node.value;
  return null;
}

function boundsOf(constraint) {
 const range = constraint.args?.[0];
 if (!range || range.kind !== "Range") throw new VmError("E_TYPE", `@${constraint.name} needs a literal range`);
 const from = boundValue(range.from);
 const to = boundValue(range.to);
 if (from === null || to === null) throw new VmError("E_TYPE", `@${constraint.name} bounds must be numbers`);
 return { from, to };
}

function literalValue(node) {
  if (!node) return null;
  if (node.kind === "Lit") return node.value;
  if (node.kind === "Ident") return node.name;
  return null;
}

/**
 * Value constraints declared with @len / @range / @matches / @oneOf / @nonEmpty. They are part of
 * the executable semantics: a violating argument or assignment refuses the whole step with
 * E_CONSTRAINT, which is what makes generated UIs disable a button instead of validating twice.
 */
function checkConstraints(where, value, constraints) {
  if (!constraints || !constraints.length) return;
  if (value === null || value === undefined) return;
  for (const c of constraints) {
    const shown = typeof value === "string" ? JSON.stringify(value) : describe(value);
    if (c.name === "nonEmpty") {
      if (typeof value === "string" && !value.trim()) throw new VmError("E_CONSTRAINT", `${where}: @nonEmpty rejects an empty text`);
      if (Array.isArray(value) && !value.length) throw new VmError("E_CONSTRAINT", `${where}: @nonEmpty rejects an empty list`);
    } else if (c.name === "len") {
      const { from, to } = boundsOf(c);
      const size = typeof value === "string" ? Array.from(value).length : Array.isArray(value) ? value.length : null;
      if (size === null) throw new VmError("E_TYPE", `${where}: @len applies to Text or a list`);
      if (size < from || size > to) throw new VmError("E_CONSTRAINT", `${where}: @len(${from}..${to}) rejects ${shown} (length ${size})`);
    } else if (c.name === "range") {
      const { from, to } = boundsOf(c);
      if (typeof value !== "number") throw new VmError("E_TYPE", `${where}: @range applies to numbers`);
      if (value < from || value > to) throw new VmError("E_CONSTRAINT", `${where}: @range(${from}..${to}) rejects ${value}`);
    } else if (c.name === "matches") {
      const pattern = literalValue(c.args?.[0]);
      if (typeof pattern !== "string") throw new VmError("E_TYPE", `${where}: @matches needs a text pattern`);
      if (typeof value !== "string") throw new VmError("E_TYPE", `${where}: @matches applies to Text`);
      let re;
      try {
        re = new RegExp(pattern);
      } catch (err) {
        throw new VmError("E_TYPE", `${where}: @matches has an invalid pattern ${JSON.stringify(pattern)}`);
      }
      if (!re.test(value)) throw new VmError("E_CONSTRAINT", `${where}: @matches(${pattern}) rejects ${shown}`);
    } else if (c.name === "oneOf") {
      const options = (c.args || []).map(literalValue).filter((v) => v !== null);
      if (!options.some((option) => eq(option, value))) {
        throw new VmError("E_CONSTRAINT", `${where}: @oneOf(${options.join("|")}) rejects ${shown}`);
      }
    }
  }
}

function recordFields(m, typeName) {
  const t = m.types.find((x) => x.name === typeName);
  return t && t.kind === "record" ? t.fields : [];
}

/** Resolve a bare identifier: local scope, entity collection, or enum member. */
function resolveIdent(ctx, name) {
  const s = ctx.scope;
  if (Object.prototype.hasOwnProperty.call(s, name)) return { found: true, value: s[name] };
  const ent = ctx.m.entities.find((e) => e.name === name);
  if (ent) return { found: true, value: listOf(ctx.state, name) };
  for (const t of ctx.m.types) {
    if (t.kind === "enum" && t.members.includes(name)) return { found: true, value: name };
  }
  for (const r of ctx.m.rules || []) {
    if (r.name === name && r.params.length === 0) return { found: true, value: evalExpr(ctx, r.body) };
  }
  return { found: false };
}

function readField(ctx, target, name) {
  if (isRef(target)) {
    const bag = ctx.state.entities[target.entity];
    const row = bag && bag[target.id];
    if (!row) throw new VmError("E_REF", `dangling reference ${target.entity}/${target.id}`);
    if (!(name in row)) throw new VmError("E_FIELD", `${target.entity}.${name} is not a field`);
    return row[name];
  }
  if (target instanceof Record2) {
    if (!(name in target.fields)) throw new VmError("E_FIELD", `${target.type}.${name} is not a field`);
    return target.fields[name];
  }
  if (Array.isArray(target)) {
    if (name === "size") return target.length;
    throw new VmError("E_FIELD", `lists have no field ${name}`);
  }
  throw new VmError("E_FIELD", `cannot read .${name} from ${describe(target)}`);
}

export function describe(v) {
  if (isRef(v)) return `${v.entity}#${v.id}`;
  if (v instanceof Record2) return `${v.type}{...}`;
  if (Array.isArray(v)) return `[${v.length}]`;
  if (v === null || v === undefined) return "null";
  return `${typeof v}(${String(v)})`;
}

function eq(a, b) {
  if (isRef(a) && isRef(b)) return a.entity === b.entity && String(a.id) === String(b.id);
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function truthy(v, where) {
  if (typeof v !== "boolean") throw new VmError("E_TYPE", `${where}: expected Boolean but got ${describe(v)}`);
  return v;
}

function num(v, where) {
  if (typeof v !== "number") throw new VmError("E_TYPE", `${where}: expected number but got ${describe(v)}`);
  return v;
}

function list(v, where) {
  if (!Array.isArray(v)) throw new VmError("E_TYPE", `${where}: expected a list but got ${describe(v)}`);
  return v;
}

function lambdaOf(ctx, expr, where) {
  if (expr && expr.kind === "Lambda") {
    return (ctxOuter, item) => evalExpr(ctxOuter.withScope({ [expr.params[0] ?? "_"]: item }), expr.body);
  }
  if (expr && expr.kind === "Ident" && expr.name === "_") return (_c, item) => item;
  // a bare field name works as a projection: sum(items, price)
  if (expr && expr.kind === "Ident") return (c, item) => readField(c, item, expr.name);
  const value = evalExpr(ctx, expr);
  void where;
  return () => value;
}

export function evalExpr(ctx, e) {
  switch (e.kind) {
    case "Lit":
      return e.value;
    case "Ident": {
      const r = resolveIdent(ctx, e.name);
      if (!r.found) throw new VmError("E_NAME", `unknown name ${JSON.stringify(e.name)}`);
      return r.value;
    }
    case "Old": {
      if (!ctx.old) throw new VmError("E_OLD", "old(...) is only available where a previous state exists");
      return evalExpr(ctx.withState(ctx.old), e.operand);
    }
    case "Member":
      return readField(ctx, evalExpr(ctx, e.object), e.name);
    case "Index": {
      const obj = evalExpr(ctx, e.object);
      const idx = num(evalExpr(ctx, e.index), "index");
      const arr = list(obj, "index target");
      if (idx < 0 || idx >= arr.length) throw new VmError("E_INDEX", "index out of bounds");
      return arr[idx];
    }
    case "New": {
      const t = ctx.m.types.find((x) => x.name === e.typeName);
      if (!t || t.kind !== "record") throw new VmError("E_TYPE", `unknown record type ${e.typeName}`);
      const args = evalArgs(ctx, e.args);
      const fields = {};
      for (const f of t.fields) {
        if (args.has(f.name)) fields[f.name] = args.get(f.name);
        else if (f.defaultValue !== null && f.defaultValue !== undefined) fields[f.name] = evalExpr(ctx, f.defaultValue);
        else if (f.optional) fields[f.name] = null;
        else throw new VmError("E_TYPE", `${e.typeName}.${f.name} has no value`);
      }
      return new Record2(e.typeName, fields);
    }
    case "Unary": {
      const v = evalExpr(ctx, e.operand);
      if (e.op === "!") return !truthy(v, "not");
      if (e.op === "-") return -num(v, "negation");
      throw new VmError("E_OP", `unknown unary operator ${e.op}`);
    }
    case "Binary":
      return evalBinary(ctx, e);
    case "Ternary":
      return truthy(evalExpr(ctx, e.cond), "condition") ? evalExpr(ctx, e.yes) : evalExpr(ctx, e.no);
    case "Lambda":
      // lambdas are only meaningful as aggregate arguments; evaluating one directly is a bug
      throw new VmError("E_LAMBDA", "lambda used outside an aggregate");
    case "Range":
      throw new VmError("E_RANGE", "ranges are only allowed in constraints");
    case "Call":
      return evalCall(ctx, e.callee, e.args);
    case "MethodCall":
      return evalMethodCall(ctx, e);
    default:
      throw new VmError("E_EXPR", `cannot evaluate ${e.kind}`);
  }
}

function evalBinary(ctx, e) {
  const op = e.op;
  if (op === "&&") return truthy(evalExpr(ctx, e.left), "and") ? truthy(evalExpr(ctx, e.right), "and") : false;
  if (op === "||") return truthy(evalExpr(ctx, e.left), "or") ? true : truthy(evalExpr(ctx, e.right), "or");
  const a = evalExpr(ctx, e.left);
  const b = evalExpr(ctx, e.right);
  switch (op) {
    case "==":
      return eq(a, b);
    case "!=":
      return !eq(a, b);
    case "<":
      return cmp(a, b) < 0;
    case "<=":
      return cmp(a, b) <= 0;
    case ">":
      return cmp(a, b) > 0;
    case ">=":
      return cmp(a, b) >= 0;
    case "+":
      if (typeof a === "string" || typeof b === "string") return String(a) + String(b);
      return num(a, "+") + num(b, "+");
    case "-":
      return num(a, "-") - num(b, "-");
    case "*":
      return num(a, "*") * num(b, "*");
    case "/":
      return divnum(a, b, "/");
    case "%":
      return divnum(a, b, "%") % divnum(a, b, "%");
    case "=>":
      return !truthy(a, "implies") || truthy(b, "implies");
    default:
      throw new VmError("E_OP", `unknown operator ${op}`);
  }
}

function divnum(a, b, op) {
  const x = num(a, op);
  const y = num(b, op);
  if (y === 0) throw new VmError("E_ZERO_DIV", `division by zero in ${op}`);
  return op === "%" ? x % y : x / y;
}

function cmp(a, b) {
  if (isRef(a) && isRef(b)) return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function evalArgs(ctx, args) {
  const out = new Map();
  for (const a of args) {
    const value = a.value.kind === "Lambda" ? a.value : evalExpr(ctx, a.value);
    if (a.name) out.set(a.name, value);
    else out.set(`$${out.size}`, value);
  }
  return out;
}

function positional(ctx, args) {
  return args.map((a, i) => {
    if (a.value.kind === "Lambda") return { name: a.name ?? `$${i}`, lambda: a.value };
    return { name: a.name ?? `$${i}`, value: evalExpr(ctx, a.value) };
  });
}

function evalMethodCall(ctx, e) {
  const target = evalExpr(ctx, e.object);
  const args = positional(ctx, e.args);
  switch (e.name) {
    case "contains":
      return list(target, `${describe(target)}.contains`).some((x) => eq(x, args[0] ? args[0].value : null));
    case "indexOf":
      return list(target, "indexOf").findIndex((x) => eq(x, args[0].value));
    case "size":
      return Array.isArray(target) ? target.length : String(target).length;
    default:
      throw new VmError("E_METHOD", `unsupported method .${e.name}()`);
  }
}

function evalCall(ctx, callee, argNodes) {
  if (!AGGREGATES.has(callee)) {
    const rule = (ctx.m.rules || []).find((r) => r.name === callee);
    if (rule) {
      const args = new Map();
      const named = new Map();
      for (const a of argNodes) {
        if (a.name) named.set(a.name, a.value);
        else named.set(rule.params[args.size]?.name, a.value);
        args.size++;
      }
      const scope = {};
      rule.params.forEach((p, i) => {
        const node = named.get(p.name) ?? [...named.values()][i];
        scope[p.name] = node ? evalExpr(ctx, node) : p.defaultValue ? evalExpr(ctx, p.defaultValue) : null;
      });
      return evalExpr(ctx.withScope(scope), rule.body);
    }
    // An action used as an expression applies its effects to the current state and yields
    // whatever it returned. The checker restricts this to effect positions.
    const actionDecl = (ctx.m.actions || []).find((a) => a.name === callee);
    if (actionDecl) {
      if (ctx.nested > 8) throw new VmError("E_CYCLE", `action ${callee} is nested too deeply (recursive action?)`);
      const provided = {};
      let positionalIndex = 0;
      for (const a of argNodes) {
        if (a.name) provided[a.name] = evalExpr(ctx, a.value);
        else {
          const p = actionDecl.params.filter((x) => !provided[x.name])[positionalIndex];
          if (p) provided[p.name] = evalExpr(ctx, a.value);
          positionalIndex++;
        }
      }
      const scope = bindParams(new Ctx(ctx.m, ctx.state, { out: ctx.out }), actionDecl.params, provided, `call ${callee}`);
      // run the nested action in its own output bucket, then fold the observables into the parent step
      const local = { events: [], toasts: [], fired: [], goto: null, returned: undefined };
      const sub = new Ctx(ctx.m, ctx.state, { scope, out: local, nested: ctx.nested + 1 });
      runStmts(sub, actionDecl.effects, local, ctx.nested + 1);
      if (ctx.out) {
        ctx.out.events.push(...local.events);
        ctx.out.toasts.push(...local.toasts);
        ctx.out.fired.push(...local.fired);
        if (local.goto) ctx.out.goto = local.goto;
      }
      return local.returned;
    }
    throw new VmError("E_NAME", `unknown function ${JSON.stringify(callee)}`);
  }

  switch (callee) {
    case "all":
    case "any": {
      const src = evalExpr(ctx, argNodes[0].value);
      const items = list(src, `${callee} source`);
      const pred = lambdaOf(ctx, argNodes[1] ? argNodeExpr(argNodes[1]) : { kind: "Lit", value: true }, callee);
      return items[callee === "all" ? "every" : "some"]((item) => truthy(pred(ctx, item), callee));
    }
    case "count": {
      const items = list(evalExpr(ctx, argNodes[0].value), "count source");
      if (!argNodes[1]) return items.length;
      const pred = lambdaOf(ctx, argNodeExpr(argNodes[1]), "count");
      return items.filter((item) => truthy(pred(ctx, item), "count")).length;
    }
    case "sum": {
      const items = list(evalExpr(ctx, argNodes[0].value), "sum source");
      const f = argNodes[1] ? lambdaOf(ctx, argNodeExpr(argNodes[1]), "sum") : (_c, x) => x;
      return items.reduce((acc, item) => acc + num(f(ctx, item), "sum"), 0);
    }
    case "min":
    case "max": {
      const items = list(evalExpr(ctx, argNodes[0].value), `${callee} source`);
      if (!items.length) return null;
      const f = argNodes[1] ? lambdaOf(ctx, argNodeExpr(argNodes[1]), callee) : (_c, x) => x;
      let best = items[0];
      let bestV = f(ctx, items[0]);
      for (const item of items.slice(1)) {
        const v = f(ctx, item);
        if (cmp(v, bestV) * (callee === "min" ? 1 : -1) > 0) {
          best = item;
          bestV = v;
        }
      }
      return best;
    }
    case "filter": {
      const items = list(evalExpr(ctx, argNodes[0].value), "filter source");
      const pred = lambdaOf(ctx, argNodeExpr(argNodes[1]), "filter");
      return items.filter((item) => truthy(pred(ctx, item), "filter"));
    }
    case "map": {
      const items = list(evalExpr(ctx, argNodes[0].value), "map source");
      const f = lambdaOf(ctx, argNodeExpr(argNodes[1]), "map");
      return items.map((item) => f(ctx, item));
    }
    case "sorted": {
      const items = [...list(evalExpr(ctx, argNodes[0].value), "sorted source")];
      const f = argNodes[1] ? lambdaOf(ctx, argNodeExpr(argNodes[1]), "sorted") : (_c, x) => x;
      return items.sort((x, y) => cmp(f(ctx, x), f(ctx, y)));
    }
    case "lookup": {
      const src = evalExpr(ctx, argNodes[0].value);
      const items = list(src, "lookup source");
      const key = evalExpr(ctx, argNodeExpr(argNodes[1]));
      if (!items.length) return null;
      const field = idFieldOf(ctx, items);
      for (const item of items) {
        if (eq(item, key)) return item;
        try {
          if (eq(readField(ctx, item, field), key)) return item;
        } catch {
          /* not a keyed record: keep looking */
        }
      }
      return null;
    }
    case "size":
      return list(evalExpr(ctx, argNodes[0].value), "size").length;
    case "contains":
      return list(evalExpr(ctx, argNodes[0].value), "contains").some((x) => eq(x, evalExpr(ctx, argNodeExpr(argNodes[1]))));
    case "concat":
      return positional(ctx, argNodes).map((a) => String(a.value)).join("");
    case "strLen":
      return String(evalExpr(ctx, argNodes[0].value)).length;
    case "lower":
      return String(evalExpr(ctx, argNodes[0].value)).toLowerCase();
    case "upper":
      return String(evalExpr(ctx, argNodes[0].value)).toUpperCase();
    case "trim":
      return String(evalExpr(ctx, argNodes[0].value)).trim();
    case "floor":
      return Math.floor(num(evalExpr(ctx, argNodes[0].value), "floor"));
    case "round":
      return Math.round(num(evalExpr(ctx, argNodes[0].value), "round"));
    case "abs":
      return Math.abs(num(evalExpr(ctx, argNodes[0].value), "abs"));
    case "now":
      return ctx.state.clock;
    case "freshId":
      return nextId(ctx);
    default:
      throw new VmError("E_NAME", `unsupported builtin ${callee}`);
  }
}

function argNodeExpr(arg) {
  return arg.value ?? arg;
}

function idFieldOf(ctx, items) {
  if (!items.length) return "id";
  const first = items[0];
  if (isRef(first)) {
    const t = entityTypeOfMachine(ctx.m, first.entity);
    const ent = ctx.m.entities.find((e) => e.name === first.entity);
    if (ent?.keyField) return ent.keyField;
    if (t) {
      const k = t.fields.find((f) => f.isKey);
      if (k) return k.name;
    }
  }
  return "id";
}

function nextId(ctx) {
  ctx.state.ids += 1;
  return `i${ctx.state.ids}`;
}

// ------------------------------------------------------ statements and actions
const STOP = "stop";

export function findAction(machine, name) {
  const decl = (machine.actions || []).find((a) => a.name === name);
  if (!decl) throw new VmError("E_NAME", `unknown action ${JSON.stringify(name)}`);
  return decl;
}

function findEntity(machine, name) {
  const e = (machine.entities || []).find((x) => x.name === name);
  if (!e) throw new VmError("E_NAME", `unknown entity ${JSON.stringify(name)}`);
  return e;
}

function keyFieldOfMachine(machine, entityDecl) {
  if (entityDecl.keyField) return entityDecl.keyField;
  const t = machine.types.find((x) => x.name === entityDecl.type);
  const k = t?.fields.find((f) => f.isKey);
  return k ? k.name : "id";
}

function writeField(ctx, target, name, value) {
  if (isRef(target)) {
    const row = ctx.state.entities[target.entity]?.[target.id];
    if (!row) throw new VmError("E_REF", `dangling reference ${target.entity}/${target.id}`);
    if (!(name in row)) throw new VmError("E_FIELD", `${target.entity}.${name} is not a field`);
    checkConstraints(`${target.entity}.${name}`, value, fieldOf(ctx.m, entityTypeOfMachine(ctx.m, target.entity), name)?.constraints);
    row[name] = value;
    return;
  }
  if (target instanceof Record2) {
    if (!(name in target.fields)) throw new VmError("E_FIELD", `${target.type}.${name} is not a field`);
    checkConstraints(`${target.type}.${name}`, value, fieldOf(ctx.m, target.type, name)?.constraints);
    target.fields[name] = value;
    return;
  }
  throw new VmError("E_SET", `cannot assign to ${describe(target)}`);
}

function evalEffectTarget(ctx, e) {
  // `set <base>.<field> = ...`: evaluate the base only, the field name stays symbolic
  if (e.kind !== "Member") throw new VmError("E_SET", "assignment target must be a field path");
  return { holder: evalExpr(ctx, e.object), field: e.name };
}

function bindParams(ctx, params, providedArgs, where = "action") {
  const scope = {};
  for (const p of params) {
    if (providedArgs && Object.prototype.hasOwnProperty.call(providedArgs, p.name)) {
      scope[p.name] = providedArgs[p.name];
    } else if (p.defaultValue !== undefined && p.defaultValue !== null) {
      scope[p.name] = evalExpr(ctx, p.defaultValue);
    } else if (p.optional) {
      scope[p.name] = null;
    } else {
      throw new VmError("E_ARG", `missing argument ${JSON.stringify(p.name)}`);
    }
    checkConstraints(`${where}, argument ${JSON.stringify(p.name)}`, scope[p.name], p.constraints);
  }
  return scope;
}

/**
 * Run an action without throwing: used by the model checker and by generated UIs to decide
 * whether a control should be disabled. `{ ok: false }` covers failed guards (E_REQUIRES),
 * inapplicable transitions, guard refusals and runtime errors alike.
 */
export function attempt(machine, state, name, providedArgs = {}) {
  try {
    const r = callAction(machine, state, name, providedArgs);
    return { ok: true, state: r.state, out: r.out };
  } catch (err) {
    if (err instanceof VmError) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

export function canRun(machine, state, name, providedArgs = {}) {
  return attempt(machine, state, name, providedArgs).ok;
}

function runStmts(ctx, stmts, out, depth) {
  for (const st of stmts) {
    const r = runStmt(ctx, st, out, depth);
    if (r === STOP) return STOP;
  }
  return undefined;
}

function runStmt(ctx, st, out, depth) {
  if (depth > 8) throw new VmError("E_CYCLE", "action call nesting too deep (recursive action?)");
  switch (st.kind) {
    case "Let": {
      ctx.scope[st.name] = evalExpr(ctx, st.expr);
      return;
    }
    case "Create": {
      const ent = findEntity(ctx.m, st.entity);
      const value = evalExpr(ctx, st.expr);
      if (!(value instanceof Record2)) throw new VmError("E_CREATE", `${st.entity}: expected a record built with new`);
      const keyName = keyFieldOfMachine(ctx.m, ent);
      const rawKey = value.fields[keyName];
      if (rawKey === null || rawKey === undefined) throw new VmError("E_CREATE", `${st.entity}: key field ${keyName} has no value`);
      const id = String(rawKey);
      if (ctx.state.entities[ent.name][id]) throw new VmError("E_DUP_KEY", `${st.entity}: duplicate key ${id}`);
      for (const f of recordFields(ctx.m, ent.type)) checkConstraints(`${ent.type}.${f.name}`, value.fields[f.name], f.constraints);
      ctx.state.entities[ent.name][id] = structuredClone(value.fields);
      // rebind the source variable so later statements address the stored instance
      if (st.expr.kind === "Ident" && ctx.scope[st.expr.name] === value) ctx.scope[st.expr.name] = new Ref(ent.name, id);
      out.created = (out.created ?? 0) + 1;
      ctx.step?.({ kind: "create", entity: ent.name, id });
      return;
    }
    case "Remove": {
      const target = evalExpr(ctx, st.target);
      const refs = Array.isArray(target) ? target : [target];
      for (const r of refs) {
        if (!isRef(r)) throw new VmError("E_REMOVE", "remove expects an entity instance or a list of instances");
        delete ctx.state.entities[r.entity][r.id];
        ctx.step?.({ kind: "remove", entity: r.entity, id: r.id });
      }
      return;
    }
    case "Set": {
      const { holder, field } = evalEffectTarget(ctx, st.path);
      writeField(ctx, holder, field, evalExpr(ctx, st.expr));
      ctx.step?.({ kind: "set", target: describe(holder), field });
      return;
    }
    case "Fire": {
      const ent = findEntity(ctx.m, st.entity);
      if (!ent.machine) throw new VmError("E_FIRE", `${st.entity} has no machine`);
      const target = evalExpr(ctx, st.target);
      if (!isRef(target)) throw new VmError("E_FIRE", `fire expects an instance reference, got ${describe(target)}`);
      const machine = ent.machine;
      const current = readField(ctx, target, machine.field);
      const tr = machine.transitions.find((t) => t.name === st.transition);
      if (!tr) throw new VmError("E_TRANSITION", `${st.entity}: unknown transition ${st.transition}`);
      if (!(tr.from.includes("*") || tr.from.includes(current))) {
        throw new VmError("E_TRANSITION", `${st.entity}.${st.transition} is not applicable from ${String(current)}`, );
      }
      if (tr.guard) {
        const g = evalExpr(ctx.withScope({ self: target }), tr.guard);
        if (!truthy(g, "transition guard")) throw new VmError("E_GUARD", `${st.entity}.${st.transition} guard refused the fire`);
      }
      writeField(ctx, target, machine.field, tr.to);
      if (tr.effects.length) runStmts(ctx.withScope({ self: target }), tr.effects, out, depth + 1);
      out.fired.push(`${st.entity}.${st.transition}: ${String(current)} -> ${tr.to}`);
      return;
    }
    case "Emit": {
      const values = {};
      for (const a of st.args) values[a.name ?? `$${Object.keys(values).length}`] = evalExpr(ctx, a.value);
      out.events.push({ event: st.event, args: values });
      return;
    }
    case "Toast": {
      out.toasts.push(st.termKey);
      return;
    }
    case "Goto": {
      const values = {};
      for (const a of st.args) values[a.name ?? `$${Object.keys(values).length}`] = evalExpr(ctx, a.value);
      out.goto = { screen: st.screen, args: values };
      return;
    }
    case "Assert": {
      if (!truthy(evalExpr(ctx, st.expr), "assert")) {
        throw new VmError("E_ASSERT", st.note ? `assert failed: ${st.note}` : `assert failed: ${JSON.stringify(st.expr)}`);
      }
      return;
    }
    case "Requires": {
      if (!truthy(evalExpr(ctx, st.expr), "requires")) {
        throw new VmError("E_REQUIRES", st.note ? `guard refused: ${st.note}` : `guard refused: precondition of the current step is false`);
      }
      return;
    }
    case "If": {
      const branch = truthy(evalExpr(ctx, st.cond), "if") ? st.then : st.else;
      return runStmts(ctx.withScope({}), branch, out, depth + 1);
    }
    case "Each": {
      const items = list(evalExpr(ctx, st.source), "repeat source");
      for (const item of items) {
        const inner = ctx.withScope({ [st.varName]: item });
        if (st.where && !truthy(evalExpr(inner, st.where), "repeat where")) continue;
        const r = runStmts(inner, st.body, out, depth + 1);
        if (r === STOP) return STOP;
      }
      return;
    }
    case "Return": {
      out.returned = evalExpr(ctx, st.expr);
      return STOP;
    }
    case "CallStmt": {
      const sub = findAction(ctx.m, st.callee);
      const provided = {};
      for (const a of st.args) provided[a.name ?? ""] = evalExpr(ctx, a.value);
      // observables (events, toasts, transitions) flow into the caller's bucket,
      // but a nested action's own `return` must not leak into the caller's return value
      const childOut = Object.assign({}, out, { events: out.events, toasts: out.toasts, fired: out.fired, goto: null, returned: undefined });
      const scoped = new Ctx(ctx.m, ctx.state, {
        scope: bindParams(new Ctx(ctx.m, ctx.state, { out: childOut }), sub.params, provided, `call ${st.callee}`),
        out: childOut,
      });
      return runStmts(scoped, sub.effects, out, depth + 1);
    }
    default:
      throw new VmError("E_STMT", `cannot execute ${st.kind}`);
  }
}

/** Apply an action to a state and return the new state plus its observable output. */
export function callAction(machine, state, name, providedArgs = {}) {
  const decl = findAction(machine, name);
  const next = cloneState(state);
  next.clock += 1;
  const out = { action: name, events: [], toasts: [], fired: [], goto: null, returned: undefined, clock: next.clock };
  const ctx = new Ctx(machine, next, {
    scope: bindParams(new Ctx(machine, next, { out }), decl.params, providedArgs, `call ${name}`),
    out,
  });
  const done = runStmts(ctx, decl.effects, out, 0);
  void done;
  return { state: next, out };
}

export function evalInMachine(machine, state, expr, scope = {}) {
  return evalExpr(new Ctx(machine, state, { scope }), expr);
}

/** Run one acceptance scenario end to end. */
export function runScenario(machine, scenario) {
  const state = initState(machine);
  const scope = {};
  const out = { events: [], toasts: [], fired: [], goto: null, created: 0 };
  const ctx = new Ctx(machine, state, { scope, out });
  const checks = [];
  try {
    runStmts(ctx, scenario.given, out, 0);
    runStmts(ctx, scenario.when, out, 0);
    for (const e of scenario.then) {
      const value = evalExpr(new Ctx(machine, state, { scope, old: null }), e);
      checks.push({ ok: truthy(value, "then"), detail: describe(value) });
    }
  } catch (err) {
    if (!(err instanceof VmError)) throw err;
    return { pass: false, error: `${err.code}: ${err.message}`, checks, out, state };
  }
  return { pass: checks.every((c) => c.ok), error: null, checks, out, state };
}

/** Stateful wrapper used by generated platform runtimes. */
export function createRuntime(machine, options = {}) {
  let state = initState(machine);
  const listeners = new Set();
  const api = {
    machine,
    locale: options.locale ?? machine.meta.locales?.[0] ?? "zh-CN",
    get state() {
      return state;
    },
    term(key) {
      const t = machine.terms[key];
      if (!t) return key;
      return t[api.locale] ?? t[machine.meta.locales?.[0]] ?? Object.values(t)[0] ?? key;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    can(name, args = {}) {
      return canRun(machine, state, name, args);
    },
    dispatch(name, args = {}) {
      const r = callAction(machine, state, name, args);
      state = r.state;
      for (const fn of listeners) fn(state, r.out);
      return r.out;
    },
    reset() {
      state = initState(machine);
      for (const fn of listeners) fn(state, null);
    },
    scenario(id) {
      const sc = (machine.scenarios || []).find((s) => s.name === id);
      if (!sc) throw new VmError("E_NAME", `unknown scenario ${id}`);
      return runScenario(machine, sc);
    },
    scenarios() {
      return (machine.scenarios || []).map((s) => ({ name: s.name, result: runScenario(machine, s) }));
    },
  };
  return api;
}
