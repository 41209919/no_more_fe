import type { Machine } from "../machine/compile.ts";
import type { VerifyResult } from "../verify.ts";
import { constraintsOf, label, pretty, prettyArgs, stmtOutline, typeLabel } from "./pretty.ts";

export interface DocBundle {
  /** file name (without folder) -> markdown content */
  files: Record<string, string>;
  order: string[];
}

function note(text: string): string {
  return text ? `  ${text}` : "";
}

function touchedEntities(machine: Machine, effects: any[]): string[] {
  const names = new Set((machine.entities as any[]).map((e) => e.name));
  const out = new Set<string>();
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.entity === "string" && names.has(node.entity)) out.add(node.entity);
    if (node.kind === "Call" && names.has(node.callee)) out.add(node.callee);
    if (node.kind === "Ident" && names.has(node.name)) out.add(node.name);
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") walk(v);
    }
  };
  (effects ?? []).forEach(walk);
  return [...out];
}

function screensUsingAction(machine: Machine, actionName: string): string[] {
  const hits: string[] = [];
  for (const s of machine.screens as any[]) {
    const flat = [...(s.elements ?? [])];
    const stack = [...flat];
    let found = false;
    while (stack.length) {
      const el = stack.pop();
      if (!el) continue;
      if (el.kind === "Repeat") stack.push(...(el.elements ?? []));
      if ((el.kind === "Button" || el.kind === "Link") && el.call?.callee === actionName) found = true;
    }
    for (const l of s.links ?? []) if (l.call?.callee === actionName) found = true;
    if (found) hits.push(s.name);
  }
  return hits;
}

function collectButtons(elements: any[]): any[] {
  const out: any[] = [];
  for (const el of elements ?? []) {
    if (el.kind === "Repeat") out.push(...collectButtons(el.elements));
    else out.push(el);
  }
  return out;
}

function table(rows: string[][]): string {
  if (!rows.length) return "_none_";
  const head = rows[0];
  const body = rows.slice(1);
  return ["| " + head.join(" | ") + " |", "|" + head.map(() => "---").join("|") + "|", ...body.map((r) => "| " + r.join(" | ") + " |")].join("\n");
}

function code(text: string): string {
  return text ? `\`${text.replace(/\|/g, "\\|")}\`` : "-";
}

export function generateDocs(machine: Machine, verification: VerifyResult | null): DocBundle {
  const files: Record<string, string> = {};
  const m = machine.meta;

  // ------------------------------------------------------------------ overview
  files["00-overview"] = `# ${m.app} - MIRA IR overview

> Generated from \`${m.sourceFile}\` by the MIRA toolchain ${m.toolchain}. Do not edit by hand: change the IR and regenerate.

- language: MIRA ${m.spec} (machine spec ${(machine as any).meta.spec})
- IR source hash: \`${m.sourceHash}\`
- entry screen: **${m.entry}**
- locales: ${m.locales.join(", ")}
- target platforms: ${m.platforms.join(", ")}
- counts: types ${(machine.types as any[]).length}, entities ${(machine.entities as any[]).length}, actions ${(machine.actions as any[]).length}, rules ${(machine.rules as any[]).length}, screens ${(machine.screens as any[]).length}, events ${(machine.events as any[]).length}, invariants ${(machine.invariants as any[]).length}, scenarios ${(machine.scenarios as any[]).length}, terms ${Object.keys(machine.terms).length}

All artifacts in this folder are produced from one IR file, so they cannot disagree: prose, diagrams, demo and platform code share the same compiled machine.

## What is modelled here

${table([
    ["kind", "names"],
    ...[
      ["entities", (machine.entities as any[]).map((e) => e.name).join(", ") || "-"],
      ["screens", (machine.screens as any[]).map((s) => s.name).join(", ") || "-"],
      ["actions", (machine.actions as any[]).map((a) => a.name).join(", ") || "-"],
      ["invariants", (machine.invariants as any[]).map((i) => i.name).join(", ") || "-"],
      ["scenarios", (machine.scenarios as any[]).map((s) => s.name).join(", ") || "-"],
    ].map((r) => r.map((c) => code(c))),
  ])}
`;

  // ------------------------------------------------------------------ entities
  const entityLines = [`# Entities and state machines`, ""];
  for (const e of machine.entities as any[]) {
    const type = (machine.types as any[]).find((t) => t.name === e.type);
    entityLines.push(`## ${e.name}: ${e.type}${e.collection ? "[]" : ""}`, "", note(e.machine ? "" : ""), "");
    if (type?.kind === "record") {
      entityLines.push(
        table([
          ["field", "type", "key", "constraints", "default"],
          ...type.fields.map((f: any) => [
            code(f.name),
            code(typeLabel(f)),
            f.isKey ? "yes" : "",
            code(constraintsOf(f)),
            f.defaultValue ? code(pretty(f.defaultValue)) : "-",
          ]),
        ]),
        "",
      );
    }
    if (e.machine) {
      const mm = e.machine;
      entityLines.push(
        `State machine on \`${mm.field}\` - initial state \`${mm.initial}\`, states: ${mm.states.map((s: string) => `\`${s}\``).join(", ")}`,
        "",
        "```mermaid",
        "stateDiagram-v2",
        `    [*] --> ${mm.initial}`,
        ...mm.transitions.flatMap((t: any) => {
          const guards = t.from.includes("*") ? mm.states : t.from;
          const details = [t.guard ? `when ${pretty(t.guard)}` : null, t.effects.length ? stmtOutline(t.effects, 2) : null]
            .filter(Boolean)
            .join(" / ");
          return guards.map((from: string) => `    ${from} --> ${t.to}: ${label(t.name)}${details ? ` (${label(details)})` : ""}`);
        }),
        "```",
        "",
        table([
          ["transition", "from", "to", "guard", "effects"],
          ...mm.transitions.map((t: any) => [
            code(t.name),
            t.from.join(", "),
            t.to,
            t.guard ? code(pretty(t.guard)) : "-",
            code(stmtOutline(t.effects, 3)),
          ]),
        ]),
        "",
      );
    }
  }
  files["10-entities"] = entityLines.join("\n");

  // ------------------------------------------------------------------- actions
  files["20-actions"] = [
    "# Actions (intent operations)",
    "",
    "Every action is a transactional state step: guards may refuse it, then all effects run in order, and its observable output (events, toasts, navigation, fired transitions) is part of the contract.",
    "",
    ...(machine.actions as any[]).map((a) => {
      const lines = [
        `## ${a.name}${a.params.length ? "" : "()"}`,
        "",
        "```mira",
        `action ${a.name}(${a.params.map((p: any) => `${p.name}: ${typeLabel(p)}${p.defaultValue ? ` = ${pretty(p.defaultValue)}` : ""}`).join(", ")})${a.returns ? ` returns ${typeLabel(a.returns)}` : ""}`,
        "```",
        "",
      ];
      if (a.preconditions?.length) {
        lines.push("Guards (all must hold, otherwise the whole step is refused):", "");
        a.preconditions.forEach((r: any) => lines.push(`- ${code(pretty(r.expr))}${r.note ? ` - ${r.note}` : ""}`));
        lines.push("");
      }
      lines.push(
        table([
          ["step", "detail"],
          ...a.effects
            .filter((s: any) => s.kind !== "Requires")
            .map((s: any, i: number) => [String(i + 1), code(stmtOutline([s], 1))]),
        ]),
        "",
      );
      const touched = touchedEntities(machine, a.effects);
      const emitters = (machine.events as any[]).filter((ev) => a.effects.some((s: any) => s.kind === "Emit" && s.event === ev.name)).map((ev) => ev.name);
      const nav = a.effects.filter((s: any) => s.kind === "Goto").map((s: any) => s.screen);
      const uses = screensUsingAction(machine, a.name);
      lines.push(
        `- reads/writes: ${touched.length ? touched.map((t) => `\`${t}\``).join(", ") : "-"}`,
        `- emits: ${emitters.length ? emitters.map((t) => `\`${t}\``).join(", ") : "-"}`,
        `- navigation: ${nav.length ? nav.map((t) => `\`${t}\``).join(", ") : "-"}`,
        `- used by screens: ${uses.length ? uses.map((t) => `\`${t}\``).join(", ") : "-"}`,
        "",
      );
      return lines.join("\n");
    }),
  ].join("\n");

  // ------------------------------------------------------------------- screens
  const screenLines = ["# Screens", "", "Screens are declarative views over the machine. Inputs feed action arguments; buttons stay disabled while guards refuse the action.", ""];
  for (const s of machine.screens as any[]) {
    screenLines.push(`## ${s.name}`, "");
    if (s.title) screenLines.push(`Title: ${code(s.title)} -> ${JSON.stringify((machine.terms as any)[s.title] ?? {})}`, "");
    const shapeRows: string[][] = [["kind", "name", "type", "definition"]];
    for (const p of s.params) shapeRows.push(["param", code(p.name), code(typeLabel(p)), "-"]);
    for (const f of s.fields) shapeRows.push(["field", code(f.name), code(typeLabel(f)), code(pretty(f.defaultValue))]);
    for (const b of s.bindings) shapeRows.push(["binding", code(b.name), "-", code(pretty(b.expr))]);
    for (const i of s.inputs) shapeRows.push(["input", code(i.name), code(typeLabel(i)), code(constraintsOf(i))]);
    if (shapeRows.length > 1) screenLines.push(table(shapeRows), "");
    const buttons = collectButtons(s.elements);
    const rows: string[][] = [["element", "label / expression", "action"]];
    for (const el of buttons) {
      if (el.kind === "Show") rows.push(["show", code(pretty(el.expr)), "-"]);
      if (el.kind === "Button") rows.push(["button", JSON.stringify(el.label), code(`${el.call?.callee}(${prettyArgs(el.call?.args)})`)]);
      if (el.kind === "Link") rows.push(["link", String(el.screen), el.call ? code(`${el.call.callee}(${prettyArgs(el.call.args)})`) : "-"]);
      if (el.kind === "Repeat") rows.push(["repeat", code(el.varName), code(pretty(el.source))]);
    }
    screenLines.push(table(rows), "");
  }
  // sitemap
  const nav = new Map<string, Set<string>>();
  for (const s of machine.screens as any[]) nav.set(s.name, new Set((s.links ?? []).map((l: any) => l.screen)));
  for (const a of machine.actions as any[]) {
    for (const s of screensUsingAction(machine, a.name)) {
      for (const g of a.effects.filter((x: any) => x.kind === "Goto")) {
        if (!nav.has(s)) nav.set(s, new Set());
        nav.get(s)!.add(g.screen);
      }
    }
  }
  screenLines.push(
    "## Sitemap",
    "",
    "```mermaid",
    "flowchart LR",
    ...(machine.screens as any[]).map((s) => `    ${s.name}["${label(s.name)}"]`),
    ...[...nav].flatMap(([from, targets]) => [...targets].map((to) => `    ${from} --> ${to}`)),
    "```",
    "",
  );
  files["30-screens"] = screenLines.join("\n");

  // ------------------------------------------------------------ rules + events
  files["40-rules-events"] = [
    "# Derived rules and domain events",
    "",
    "Rules are pure functions over the current state; they never mutate.",
    "",
    table([
      ["rule", "signature", "definition"],
      ...(machine.rules as any[]).map((r) => [
        code(r.name),
        code(`(${r.params.map((p: any) => `${p.name}: ${typeLabel(p)}`).join(", ")}): ${typeLabel(r.returns)}`),
        code(pretty(r.body)),
      ]),
    ]),
    "",
    "## Events",
    "",
    table([
      ["event", "fields"],
      ...(machine.events as any[]).map((e) => [code(e.name), code(e.fields.map((f: any) => `${f.name}: ${typeLabel(f)}`).join(", "))]),
    ]),
    "",
  ].join("\n");

  // ---------------------------------------------------------------- invariants
  files["50-invariants"] = [
    "# Invariants (formal obligations)",
    "",
    "These predicates must hold in every reachable state. The toolchain checks them by bounded model checking; \`nfe verify\` is the gate.",
    "",
    table([
      ["invariant", "predicate", "why"],
      ...(machine.invariants as any[]).map((i) => [code(i.name), code(pretty(i.expr)), i.note || "-"]),
    ]),
    "",
    verification
      ? `- checked states: ${verification.coverage.statesExplored}, action applications: ${verification.coverage.stepsExplored}${verification.coverage.truncated ? " (search truncated)" : ""}`
      : "- not verified in this run (run `nfe verify` to produce a report)",
    "",
  ].join("\n");

  // --------------------------------------------------------------- flows / i18n
  const flowLines = ["# User flows", "", "Flows describe intended user journeys; they are documentation, not execution.", ""];
  for (const f of machine.flows as any[]) {
    flowLines.push(
      `## ${f.name}`,
      "",
      f.note ? f.note : "",
      "",
      "```mermaid",
      "flowchart LR",
      ...f.steps.flatMap((step: any, i: number) => {
        const id = `s${i}`;
        const text = step.kind === "at" ? `screen ${step.ref}` : step.kind === "do" ? `action ${step.ref}` : label(step.label);
        const shape = step.kind === "at" ? `${id}(["${text}"])` : step.kind === "do" ? `${id}[${label(text)}]` : `${id}{{"${text}"}}`;
        const edge = i + 1 < f.steps.length ? `\n    ${id} --> s${i + 1}` : "";
        return [`    ${shape}`, edge];
      }),
      "```",
      "",
    );
  }
  files["60-flows"] = flowLines.join("\n");

  files["70-terms"] = [
    "# Copy and locales",
    "",
    table([
      ["key", ...m.locales],
      ...Object.entries(machine.terms as Record<string, Record<string, string>>).map(([key, texts]) => [
        code(key),
        ...m.locales.map((loc) => String(texts[loc] ?? "_(missing)_")),
      ]),
    ]),
    "",
  ].join("\n");

  // ------------------------------------------------------------- verification
  if (verification) {
    const c = verification.coverage;
    files["80-verification"] = [
      "# Verification report",
      "",
      `- result: **${verification.ok ? "VERIFIED" : "NOT VERIFIED"}**`,
      `- bound: depth ${verification.options.depth}, instances per entity ${verification.options.instances}`,
      `- states explored: ${c.statesExplored}; action applications evaluated: ${c.stepsExplored}; deepest path: ${c.maxDepthReached}${c.truncated ? "; search truncated" : ""}`,
      "",
      "## Scenarios",
      "",
      table([
        ["scenario", "result"],
        ...c.scenarios.map((s) => [code(s.scenario), s.pass ? "pass" : "**fail**"]),
      ]),
      "",
      "## Automaton coverage",
      "",
      table([
        ["entity", "state", "visits"],
        ...c.automatonStates.map((a) => [code(a.entity), code(a.state), String(a.visits)]),
      ]),
      "",
      "## Transition coverage",
      "",
      table([
        ["entity", "transition", "fires"],
        ...c.transitions.map((t) => [code(t.entity), code(t.transition), String(t.fires)]),
      ]),
      "",
      "## Action enablement",
      "",
      table([
        ["action", "enabled in states", "refusals"],
        ...c.actions.map((a) => [code(a.action), String(a.enabledVisits), Object.entries(a.refused).map(([k, v]) => `${k} x${v}`).join(", ") || "-"]),
      ]),
      "",
      "## Findings",
      "",
      verification.findings.length
        ? verification.findings.map((f) => `- \`${f.code}\` (${f.severity}) ${f.message}`).join("\n")
        : "- none: every invariant held in every reachable state",
      "",
    ].join("\n");
  }

  const order = Object.keys(files).sort();
  return { files, order };
}
