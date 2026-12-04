import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIGHTS, mustCompile } from "./helpers.ts";
import { verify } from "../src/verify.ts";

const OPTIONS = { depth: 3, instances: 2 };

function codes(result: any) {
  return result.findings.map((f: any) => f.code);
}

describe("bounded model check", () => {
  it("verifies a well formed model and counts coverage", () => {
    const machine = mustCompile(LIGHTS);
    const result = verify(machine as never, OPTIONS);
    assert.deepEqual(result.findings.filter((f: any) => f.severity === "error"), []);
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.ok(result.coverage.statesExplored > 1);
    const fires = Object.fromEntries(result.coverage.transitions.map((t: any) => [`${t.entity}.${t.transition}`, t.fires]));
    assert.ok(fires["lights.turnOn"] > 0, "transition turnOn must fire during exploration");
    const action = result.coverage.actions.find((a: any) => a.action === "powerOff");
    assert.ok(action.enabledVisits > 0, "powerOff becomes enabled once a light is on");
    assert.ok(Object.keys(action.refused).includes("E_REQUIRES"));
  });

  it("reports a counterexample when an invariant can break", () => {
    // reuse Detail's existing button so the new action is reachable and its term key known
    const source =
      LIGHTS.replace(
        'button "app.bump" do bump(id = id, by = 2)',
        'button "app.bump" do corrupt(id = id)',
      ) + `

action corrupt(id: ID) {
  let item = lookup(lights, id)
  requires item != null
  set item.count = 0 - 1
}
`;
    const machine = mustCompile(source);
    const result = verify(machine as never, OPTIONS);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes("NFE-402"), `got ${codes(result).join(",")}`);
    const finding = result.findings.find((f: any) => f.code === "NFE-402");
    assert.ok(finding.trace && finding.trace.length >= 1, "counterexample trace expected");
    assert.ok(finding.trace.some((step: any) => step.action === "corrupt"), `trace was ${JSON.stringify(finding.trace)}`);
  });

  it("flags a transition that can never fire", () => {
    const source = LIGHTS.replace(
      "transition turnOff: on -> off",
      "transition turnOff: on -> off\n\n    transition hopeless: off -> on when false",
    );
    const result = verify(mustCompile(source) as never, OPTIONS);
    assert.ok(codes(result).includes("NFE-312"), `got ${codes(result).join(",")}`);
  });

  it("flags a button that is disabled in every explored state", () => {
    const source =
      LIGHTS.replace(
        'button "app.bump" do bump(id = id, by = 2)',
        'button "app.bump" do deadEnd(id = id)',
      ) + `

action deadEnd(id: ID) {
  let item = lookup(lights, id)
  requires false
  set item.count = item.count + 1
}
`;
    const result = verify(mustCompile(source) as never, OPTIONS);
    assert.ok(codes(result).includes("NFE-313"), `got ${codes(result).join(",")}`);
  });

  it("warns when the bound cut the search short", () => {
    const result = verify(mustCompile(LIGHTS) as never, { depth: 1, instances: 1 });
    assert.ok(codes(result).includes("NFE-405") || !result.coverage.truncated, "truncation should be reported or absent");
    if (result.coverage.truncated) assert.ok(codes(result).includes("NFE-405"));
  });
});
