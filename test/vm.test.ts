import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIGHTS, mustCompile } from "./helpers.ts";
import * as vm from "../src/machine/vm.js";

function fresh() {
  const machine = mustCompile(LIGHTS);
  const state = vm.initState(machine);
  return { machine, state };
}

describe("virtual machine", () => {
  it("applies an action and reports its observable output", () => {
    const { machine, state } = fresh();
    const out = vm.callAction(machine, state, "add", { id: "a1" }).out;
    assert.equal(out.created, 1);
    // `create` rebinds the local name to the stored instance, so the action returns a reference
    assert.deepEqual({ entity: out.returned.entity, id: out.returned.id }, { entity: "lights", id: "a1" });
    const added = vm.callAction(machine, state, "add", { id: "a2" }).state;
    assert.deepEqual(Object.keys(added.entities.lights), ["a2"]);
  });

  it("refuses a whole step when a precondition fails, without touching the state", () => {
    const { machine, state } = fresh();
    const created = vm.callAction(machine, state, "add", { id: "a1" }).state;
    const before = vm.fingerprint(created);
    const refused = vm.attempt(machine, created, "powerOff", { id: "a1" });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "E_REQUIRES");
    assert.equal(vm.fingerprint(created), before);
    assert.equal(vm.canRun(machine, created, "powerOff", { id: "a1" }), false);
    assert.equal(vm.canRun(machine, created, "powerOn", { id: "a1" }), true);
  });

  it("enforces value constraints at run time", () => {
    const { machine, state } = fresh();
    const created = vm.callAction(machine, state, "add", { id: "a1" }).state;
    const tooLong = vm.attempt(machine, created, "add", { id: "this-one-is-far-too-long" });
    assert.equal(tooLong.code, "E_CONSTRAINT");
    assert.match(tooLong.message, /@len\(1\.\.8\)/);
    const badNum = vm.attempt(machine, created, "bump", { id: "a1", by: 999 });
    assert.equal(badNum.code, "E_CONSTRAINT");
    assert.match(badNum.message, /@range\(1\.\.5\)/);
  });

  it("refuses duplicate keys and unknown instances", () => {
    const { machine, state } = fresh();
    const created = vm.callAction(machine, state, "add", { id: "a1" }).state;
    assert.equal(vm.attempt(machine, created, "add", { id: "a1" }).code, "E_DUP_KEY");
    assert.equal(vm.attempt(machine, created, "powerOn", { id: "nope" }).code, "E_REQUIRES");
  });

  it("walks the automaton and keeps the clock deterministic", () => {
    const { machine, state } = fresh();
    let current = vm.callAction(machine, state, "add", { id: "a1" }).state;
    const first = vm.callAction(machine, current, "powerOn", { id: "a1" });
    assert.equal(first.state.entities.lights.a1.state, "on");
    assert.equal(first.state.entities.lights.a1.count, 1);
    // firing an inapplicable transition is refused: the machine stays deterministic
    assert.equal(vm.attempt(machine, first.state, "powerOn", { id: "a1" }).code, "E_REQUIRES");
    const off = vm.callAction(machine, first.state, "powerOff", { id: "a1" }).state;
    assert.equal(off.entities.lights.a1.state, "off");
    assert.ok(first.state.clock > current.clock);
  });

  it("emits goto as navigation output", () => {
    const { machine, state } = fresh();
    const created = vm.callAction(machine, state, "add", { id: "a1" }).state;
    const out = vm.callAction(machine, created, "showDetail", { id: "a1" }).out;
    assert.deepEqual(out.goto, { screen: "Detail", args: { id: "a1" } });
  });

  it("runs acceptance scenarios and reports failures", () => {
    const { machine } = fresh();
    const result = vm.runScenario(machine, machine.scenarios[0]);
    assert.equal(result.pass, true, JSON.stringify(result.checks));
    const broken = structuredClone(machine);
    broken.scenarios[0].then.push({ kind: "Binary", op: "==", left: { kind: "Lit", lit: "num", value: 1 }, right: { kind: "Lit", lit: "num", value: 2 } });
    assert.equal(vm.runScenario(broken, broken.scenarios[0]).pass, false);
  });

  it("exposes a runtime facade with locale fallback", () => {
    const { machine } = fresh();
    const rt = vm.createRuntime(machine, { locale: "en-US" });
    assert.equal(rt.term("app.home"), "首页", "unknown locale falls back to the declared one");
    rt.dispatch("add", { id: "b1" });
    assert.deepEqual(Object.keys(rt.state.entities.lights), ["b1"]);
    rt.reset();
    assert.deepEqual(Object.keys(rt.state.entities.lights), []);
    assert.ok(rt.scenarios().every((s: any) => s.result.pass));
  });
});
