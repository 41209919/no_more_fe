import { createHash } from "node:crypto";
import type * as A from "../ast.ts";
import { MACHINE_SPEC } from "./vm.js";

export const TOOLCHAIN_VERSION = "0.1.0";

export interface MachineType {
  name: string;
  kind: "enum" | "record";
  members?: string[];
  fields?: MachineField[];
}

export interface MachineField {
  name: string;
  type: string;
  optional: boolean;
  array: boolean;
  isKey: boolean;
  isReadonly: boolean;
  constraints: { name: string; args: unknown[] }[];
  defaultValue: unknown;
}

export interface Machine {
  meta: {
    language: string;
    spec: string;
    toolchain: string;
    app: string;
    entry: string | null;
    locales: string[];
    platforms: string[];
    sourceHash: string;
    sourceFile: string;
    compiledAt: string;
  };
  types: MachineType[];
  entities: unknown[];
  actions: unknown[];
  rules: unknown[];
  events: unknown[];
  screens: unknown[];
  invariants: unknown[];
  scenarios: unknown[];
  flows: unknown[];
  terms: Record<string, Record<string, string>>;
}

/** Strip source positions from an expression/statement subtree. */
export function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "line" || k === "column") continue;
      out[k] = strip(v);
    }
    return out;
  }
  return node;
}

function typeRef(t: A.TypeNode): { type: string; optional: boolean; array: boolean } {
  return { type: t.name, optional: t.optional, array: t.array };
}

function field(f: A.FieldDecl): MachineField {
  return {
    name: f.name,
    ...typeRef(f.type),
    isKey: f.isKey,
    isReadonly: f.isReadonly,
    constraints: f.constraints.map((c) => ({ name: c.name, args: c.args.map(strip) })),
    defaultValue: f.defaultValue ? strip(f.defaultValue) : null,
  };
}

export function compileDocument(doc: A.Document, source: string): Machine {
  const appName = doc.app?.name ?? "App";
  return {
    meta: {
      language: "MIRA",
      spec: MACHINE_SPEC,
      toolchain: TOOLCHAIN_VERSION,
      app: appName,
      entry: doc.app?.entry ?? null,
      locales: doc.app?.locales ?? ["zh-CN"],
      platforms: doc.app?.platforms ?? ["web"],
      sourceHash: "sha256:" + createHash("sha256").update(source, "utf8").digest("hex"),
      sourceFile: doc.file.replace(/\\/g, "/").split("/").pop() ?? doc.file,
      compiledAt: new Date().toISOString(),
    },
    types: doc.types.map((t) =>
      t.members.length
        ? { name: t.name, kind: "enum" as const, members: t.members }
        : { name: t.name, kind: "record" as const, fields: t.fields.map(field) },
    ),
    entities: doc.entities.map((e) => ({
      name: e.name,
      type: e.typeName,
      collection: e.collection,
      optional: e.optional,
      keyField: keyFieldOf(doc, e.typeName),
      machine: e.machine
        ? {
            field: e.machine.field,
            initial: e.machine.initial,
            states: e.machine.states,
            transitions: e.machine.transitions.map((t) => ({
              name: t.name,
              from: t.from,
              to: t.to,
              guard: t.guard ? strip(t.guard) : null,
              effects: t.effects.map(strip),
            })),
          }
        : null,
    })),
    actions: doc.actions.map((a) => ({
      name: a.name,
      params: a.params.map(field),
      returns: a.returns ? typeRef(a.returns) : null,
      // guards are ordinary statements inside effects; they are lifted out here for docs and UIs
      preconditions: a.effects.filter((s) => s.kind === "Requires").map((s) => ({ expr: strip((s as any).expr), note: (s as any).note })),
      effects: a.effects.map(strip),
    })),
    rules: doc.rules.map((r) => ({
      name: r.name,
      params: r.params.map(field),
      returns: typeRef(r.returns),
      body: strip(r.body),
    })),
    events: doc.events.map((e) => ({ name: e.name, fields: e.fields.map(field) })),
    screens: doc.screens.map((s) => ({
      name: s.name,
      title: s.title,
      params: s.params.map(field),
      bindings: s.bindings.map((b) => ({ name: b.name, expr: strip(b.expr) })),
      fields: s.fields.map(field),
      inputs: s.inputs.map(field),
      elements: s.elements.map(strip),
      links: s.links.map((l) => ({ screen: l.screen, call: l.call ? strip(l.call) : null })),
    })),
    invariants: doc.invariants.map((i) => ({ name: i.name, expr: strip(i.expr), note: i.note })),
    scenarios: doc.scenarios.map((s) => ({
      name: s.name,
      given: s.given.map(strip),
      when: s.when.map(strip),
      then: s.then.map(strip),
    })),
    flows: doc.flows.map((f) => ({ name: f.name, steps: f.steps })),
    terms: Object.fromEntries(doc.terms.map((t) => [t.name, t.texts])),
  };
}

function keyFieldOf(doc: A.Document, typeName: string): string | null {
  const t = doc.types.find((x) => x.name === typeName);
  if (!t) return null;
  const k = t.fields.find((f) => f.isKey);
  return k ? k.name : null;
}

export function machineDigest(machine: Machine): string {
  const stable = JSON.stringify(machine, (key, value) => (key === "compiledAt" ? undefined : value));
  return "sha256:" + createHash("sha256").update(stable, "utf8").digest("hex");
}
