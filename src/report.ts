import type { Diagnostic } from "./diagnostics.ts";
import { formatDiagnostic } from "./diagnostics.ts";
import type { Machine } from "./machine/compile.ts";
import { machineDigest } from "./machine/compile.ts";
import type { VerifyResult } from "./verify.ts";

export function runVerifyReport(result: VerifyResult, opts: { json: boolean }): void {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const c = result.coverage;
  console.log(`nfe verify (bounded model check, depth ${result.options.depth}, instances ${result.options.instances})`);
  console.log(
    `  states ${c.statesExplored} | action applications ${c.stepsExplored} | deepest path ${c.maxDepthReached}${c.truncated ? " | truncated" : ""}`,
  );
  console.log(`  automaton states ${c.automatonStates.length} | transitions ${c.transitions.length} | actions ${c.actions.length} | scenarios ${c.scenarios.length}`);
  if (!result.findings.length) console.log("  all invariants hold in every reachable state");
  for (const f of result.findings) {
    console.log(`  ${f.severity === "error" ? "FAIL" : "warn"} [${f.code}] ${f.message}`);
    if (f.trace) {
      console.log("        counterexample:");
      for (const step of f.trace) {
        const args = Object.entries(step.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ");
        console.log(`          ${step.action}${args ? `(${args})` : ""}${step.note ? `   # ${step.note}` : ""}`);
      }
    }
    if (f.detail) console.log(f.detail.split("\n").map((l) => `          ${l}`).join("\n"));
  }
  const passed = c.scenarios.filter((s) => s.pass).length;
  console.log(`  scenarios ${passed}/${c.scenarios.length} pass`);
  for (const a of c.actions) {
    const refused = Object.entries(a.refused).map(([code, n]) => `${code} x${n}`);
    console.log(`    action ${a.action}: enabled ${a.enabledVisits} times${refused.length ? `, refused ${refused.join(", ")}` : ""}`);
  }
  console.log(`  ${result.ok ? "VERIFIED" : "NOT VERIFIED"}`);
}

/** Stable machine-readable summary; the AI feedback loop reads this shape. */
export function reportPayload(machine: Machine | null, diagnostics: Diagnostic[]): any {
  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    machine: machine
      ? {
          digest: machineDigest(machine),
          app: machine.meta.app,
          spec: machine.meta.spec,
          toolchain: machine.meta.toolchain,
          sourceHash: machine.meta.sourceHash,
          counts: {
            types: machine.types.length,
            entities: machine.entities.length,
            actions: machine.actions.length,
            rules: machine.rules.length,
            screens: machine.screens.length,
            events: machine.events.length,
            invariants: machine.invariants.length,
            scenarios: machine.scenarios.length,
            flows: machine.flows.length,
            terms: Object.keys(machine.terms).length,
          },
          platforms: machine.meta.platforms,
          locales: machine.meta.locales,
          entry: machine.meta.entry,
        }
      : null,
    diagnostics,
  };
}

export function runReport(machine: Machine | null, diagnostics: Diagnostic[], opts: { json: boolean }): void {
  const payload = reportPayload(machine, diagnostics);
  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log("nfe report");
  if (machine) {
    const c = payload.machine!.counts;
    console.log(
      `  ${machine.meta.app} (MIRA ${machine.meta.spec}, toolchain ${machine.meta.toolchain}) types ${c.types} entities ${c.entities} actions ${c.actions} rules ${c.rules} screens ${c.screens} events ${c.events} invariants ${c.invariants} scenarios ${c.scenarios} flows ${c.flows} terms ${c.terms}`,
    );
    console.log(`  platforms ${machine.meta.platforms.join(",")} locales ${machine.meta.locales.join(",")} entry ${machine.meta.entry}`);
    console.log(`  ${payload.machine!.digest.slice(0, 24)}... from ${machine.meta.sourceFile}`);
  }
  for (const d of diagnostics) console.log(formatDiagnostic(d));
  if (!diagnostics.length) console.log("  no diagnostics");
}
