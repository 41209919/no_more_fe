import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { compileSource, errorCodes, mustCompile, LIGHTS } from "./helpers.ts";
import { machineDigest } from "../src/machine/compile.ts";

const CORPUS = new URL("./corpus/", import.meta.url);

describe("language", () => {
  it("compiles the shared fixture without diagnostics", () => {
    const { diagnostics, machine } = compileSource(LIGHTS);
    assert.deepEqual(diagnostics, [], `unexpected diagnostics: ${JSON.stringify(diagnostics)}`);
    assert.ok(machine);
    assert.equal(machine.meta.app, "TinyApp");
    assert.equal(machine.meta.entry, "Home");
    assert.deepEqual(machine.meta.platforms, ["web"]);
  });

  it("keeps compilation deterministic", () => {
    const a = mustCompile(LIGHTS);
    const b = mustCompile(LIGHTS);
    assert.equal(machineDigest(a), machineDigest(b));
    assert.equal(JSON.stringify(a.types), JSON.stringify(b.types));
  });

  it("reports reserved word misuse as a syntax error", () => {
    const bad = LIGHTS.replace('action bump(id: ID, by: Int @range(1..5)) {', 'action bump(id: ID, in: Int) {');
    const { diagnostics } = compileSource(bad);
    assert.ok(errorCodes(diagnostics).some((c) => c.startsWith("NFE-1")), `got ${JSON.stringify(diagnostics)}`);
  });

  it("rejects unknown references and bad constraint arity", () => {
    const bad = LIGHTS.replace("set item.count = item.count + by", "set item.count = item.missing + by");
    const codes = errorCodes(compileSource(bad).diagnostics);
    assert.ok(codes.includes("NFE-205"), `got ${codes.join(",")}`);

    const badConstraint = LIGHTS.replace("@range(1..5)", "@range(1..5, 3)");
    assert.ok(errorCodes(compileSource(badConstraint).diagnostics).includes("NFE-206"));
  });

  it("detects duplicate declarations and cyclic rules", () => {
    const dup = `${LIGHTS}\naction add(id: ID @len(1..8)) {\n  let x = 1\n}\n`;
    assert.ok(errorCodes(compileSource(dup).diagnostics).includes("NFE-201"));

    const cyclic = `${LIGHTS}\nrule loopA: Int = loopB()\nrule loopB: Int = loopA()\n`;
    assert.ok(errorCodes(compileSource(cyclic).diagnostics).includes("NFE-207"));
  });

  it("flags missing copy keys and unreachable screens", () => {
    const missingTerm = LIGHTS.replace('term "app.on" {', 'term "other.on" {');
    assert.ok(errorCodes(compileSource(missingTerm).diagnostics).includes("NFE-307"));

    const orphan = `${LIGHTS}\nscreen Nowhere {\n  title "app.detail"\n}\n`;
    const codes = compileSource(orphan).diagnostics.map((d) => d.code);
    assert.ok(codes.includes("NFE-309"), `got ${codes.join(",")}`);
  });

  it("keys every entity instance by its declared key field", () => {
    const machine = mustCompile(LIGHTS);
    assert.deepEqual(machine.entities.map((e: any) => [e.name, e.keyField]), [["lights", "id"]]);
    assert.deepEqual(machine.entities[0].machine.states, ["off", "on"]);
  });
});

describe("negative corpus", () => {
  const files = readdirSync(CORPUS).filter((f) => f.endsWith(".mira")).sort();
  assert.ok(files.length >= 4, "expected negative corpus files");
  for (const file of files) {
    const [name, expected] = file.replace(".mira", "").split("__");
    it(`reports ${expected} for ${name}`, () => {
      const source = readFileSync(new URL(file, CORPUS), "utf8");
      // corpus files assert the code itself; severity may be warning for structural facts
      const codes = compileSource(source, file).diagnostics.map((d) => d.code);
      assert.ok(codes.includes(expected), `expected ${expected}, got ${codes.join(",") || "no errors"}`);
    });
  }
});
