import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DiagnosticBag } from "../src/diagnostics.ts";
import { parse } from "../src/parser.ts";
import { checkDocument } from "../src/checker.ts";
import { compileDocument, type Machine } from "../src/machine/compile.ts";
import type { Document } from "../src/ast.ts";
import {
  analyzeGates,
  buildGateContext,
  gateBlockers,
  gateDiagnostics,
  makeApproval,
  parseBrief,
  readApproval,
  tracesFromNote,
  writeApproval,
  approvalStatus,
  type GateContext,
} from "../src/gates.ts";
import { runArtifactCommand } from "../src/artifacts.ts";

const BRIEF = `# brief: gate

> 一句话：能加东西，能数数。

## 需求

- [REQ-01] 加一个东西，要有 id。 ← 用户 2026-12-04
- [REQ-02] 首页显示总数。 ← 用户 2026-12-04

## 提问与回答

- [Q-01] 要能删吗？
  - A: 先不要。

## 决策

- [D-01] 只做新增和计数。
`;

const IR = `spec 0.1

app GateApp {
  entry: Home
  locales: "zh-CN"
  platforms: web
}

/// 记录一个东西。 @trace REQ-01
type Item {
  key id: ID @len(1..8)
  count: Int = 0
}

/// 东西集合。 @trace REQ-01
entity things: Item[]

/// 派生量：有多少东西。 @trace REQ-02
rule howMany: Int = count(things, x => x.count >= 0)

/// 加一个东西。 @trace REQ-01
action add(id: ID @len(1..8)) returns Item {
  let item = new Item(id = id)
  create things from item
  return item
}

/// 防御性不变量，实现自己加的。 @local
invariant countsAreSane {
  all(things, x => x.count >= 0)
}

/// 首页。 @trace REQ-02
screen Home {
  title "app.home"
  bind total = howMany
  input pickId: ID
  button "app.add" do add(id = pickId)
}

term "app.home" {
  "zh-CN": "首页"
}

term "app.add" {
  "zh-CN": "加一个"
}
`;

interface Pair {
  doc: Document;
  machine: Machine;
  diagnostics: DiagnosticBag;
}

/** Mirror what the CLI does: parse, check, compile, then lay the gate layer on top. */
function loadPair(source: string, irPath: string, briefPath?: string): Pair {
  const bag = new DiagnosticBag();
  const doc = parse(source, irPath, bag);
  assert.ok(doc, "fixture should parse");
  checkDocument(doc!, bag);
  const machine = compileDocument(doc!, source);
  return { doc: doc!, machine, diagnostics: bag };
}

function contextFor(pair: Pair, irPath: string, briefPath?: string): GateContext {
  return buildGateContext(pair.doc, pair.machine, { irFile: irPath, briefPath });
}

function scratch(): { dir: string; irPath: string; briefPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "nfe-gates-"));
  const irPath = join(dir, "gate.mira");
  const briefPath = join(dir, "brief.md");
  writeFileSync(briefPath, BRIEF, "utf8");
  return { dir, irPath, briefPath };
}

describe("brief parsing", () => {
  it("reads requirements, questions and decisions with sources", () => {
    const brief = parseBrief(BRIEF, "brief.md", ".");
    assert.deepEqual(
      brief.items.map((i) => i.id),
      ["REQ-01", "REQ-02", "Q-01", "D-01"],
    );
    assert.equal(brief.items[0].source, "用户 2026-12-04");
    assert.equal(brief.items[2].answer, "先不要。");
    assert.equal(brief.intent.length, 1);
    assert.match(brief.digest, /^sha256:/);
  });

  it("treats a question without an answer as open", () => {
    assert.equal(parseBrief("- [Q-07] 要删除吗？\n\n## 需求", "brief.md", ".").items[0].answer, null);
    assert.equal(parseBrief("- [Q-07] 要删除吗？\n  - A: 不要。", "brief.md", ".").items[0].answer, "不要。");
    assert.equal(parseBrief("- [Q-07] 要删除吗？\n回答：不要。", "brief.md", ".").items[0].answer, "不要。");
  });

  it("reads trace markers out of a doc note", () => {
    assert.deepEqual(tracesFromNote("新增一条。 @trace REQ-01, REQ-08"), { ids: ["REQ-01", "REQ-08"], local: false });
    assert.deepEqual(tracesFromNote("自己加的。 @local"), { ids: [], local: true });
    assert.deepEqual(tracesFromNote("缩写形式 @REQ-03"), { ids: ["REQ-03"], local: false });
  });
});

describe("traceability checks", () => {
  it("reports nothing when every requirement has an implementation", () => {
    const { dir, irPath, briefPath } = scratch();
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);
    assert.deepEqual(ctx.diagnostics, [], `got ${JSON.stringify(ctx.diagnostics)}`);
    assert.equal(ctx.payload.coverage.requirements, 2);
    assert.equal(ctx.payload.coverage.covered, 2);
    assert.equal(ctx.payload.trace.normative, 6);
    assert.equal(ctx.payload.trace.traced, 5);
    assert.equal(ctx.payload.trace.local, 1);
    assert.equal(ctx.approvalState, "missing");
  });

  it("flags unknown requirement references as errors (NFE-501)", () => {
    const { irPath, briefPath } = scratch();
    const pair = loadPair(IR.replace("@trace REQ-02\nrule howMany", "@trace REQ-77\nrule howMany"), irPath);
    const codes = contextFor(pair, irPath, briefPath).diagnostics.map((d) => d.code);
    assert.ok(codes.includes("NFE-501"), codes.join(","));
  });

  it("flags untraced normative declarations (NFE-502) and uncovered requirements (NFE-503)", () => {
    const { irPath, briefPath } = scratch();
    // drop the marker on the rule: it now has no stated source
    const pair = loadPair(IR.replace(" @trace REQ-02\nrule howMany", "\nrule howMany"), irPath);
    const analysis = analyzeGates(pair.doc, parseBrief(BRIEF, briefPath, "."));
    const codes = gateDiagnostics(pair.doc, parseBrief(BRIEF, briefPath, "."), analysis).map((d) => d.code);
    assert.ok(codes.includes("NFE-502"), codes.join(","));
  });

  it("reports a requirement nobody implements (NFE-503)", () => {
    const { irPath, briefPath } = scratch();
    writeFileSync(briefPath, `${BRIEF}\n- [REQ-09] 谁也没实现。 ← 用户\n`, "utf8");
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);
    const finding = ctx.diagnostics.find((d) => d.code === "NFE-503");
    assert.ok(finding, JSON.stringify(ctx.diagnostics));
    assert.equal(finding!.file.replace(/\\/g, "/").endsWith("brief.md"), true);
    assert.deepEqual(ctx.payload.coverage.uncovered, ["REQ-09"]);
  });

  it("warns when a question is still open (NFE-507) and says so when the brief is missing (NFE-509)", () => {
    const { irPath, briefPath } = scratch();
    writeFileSync(briefPath, BRIEF.replace(/\r?\n\s*- A: .*/, ""), "utf8");
    const pair = loadPair(IR, irPath);
    let codes = contextFor(pair, irPath, briefPath).diagnostics.map((d) => d.code);
    assert.ok(codes.includes("NFE-507"), codes.join(","));

    // an IR file with no brief next to it and no specs/<slug>/brief.md says so (NFE-509)
    const lonelyDir = mkdtempSync(join(tmpdir(), "nfe-nobrief-"));
    const lonelyPair = loadPair(IR, join(lonelyDir, "gate.mira"));
    codes = contextFor(lonelyPair, join(lonelyDir, "gate.mira")).diagnostics.map((d) => d.code);
    assert.ok(codes.includes("NFE-509"), codes.join(","));
  });
});

describe("approval gate", () => {
  it("writes a sign-off bound to both digests and detects a stale IR", async () => {
    const { irPath, briefPath, dir } = scratch();
    const outDir = join(dir, "out");
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);

    // no platform code before approval
    const refused = await runArtifactCommand(
      "codegen",
      pair.machine,
      { file: irPath, source: IR, diagnostics: pair.diagnostics, machine: pair.machine, doc: pair.doc, gate: ctx },
      { out: outDir, targets: ["web"], depth: 2, instances: 1 },
    );
    assert.equal(refused, 1, "codegen must refuse without a sign-off");

    // --skip-gate lets experiments through but says so
    const skipped = await runArtifactCommand(
      "codegen",
      pair.machine,
      { file: irPath, source: IR, diagnostics: pair.diagnostics, machine: pair.machine, doc: pair.doc, gate: ctx },
      { out: outDir, targets: ["web"], depth: 2, instances: 1, skipGate: true },
    );
    assert.equal(skipped, 0);

    const approval = makeApproval({
      machine: pair.machine,
      brief: ctx.brief,
      by: "tester",
      note: "ok",
      depth: 2,
      instances: 1,
      findings: 0,
      statesExplored: 3,
      scenarios: [{ name: "turnsOn", pass: true }],
    });
    writeApproval(ctx.approvalFile, approval);
    const reread = readApproval(join(dir, "approval.json"));
    assert.equal(reread!.approvedBy, "tester");
    assert.equal(approvalStatus(reread, pair.machine, ctx.brief), "approved");

    // same brief, different model semantics -> stale-ir
    const changed = loadPair(`${IR}\n\n/// 多一个界面。 @trace REQ-02\nscreen Other {\n  title "app.home"\n}\n`, irPath);
    const changedCtx = contextFor(changed, irPath, briefPath);
    assert.equal(changedCtx.approvalState, "stale-ir");

    // a brief edit invalidates the same sign-off even when the IR is untouched
    writeFileSync(briefPath, `${BRIEF}\n- [REQ-98] 新加一条需求。 ← 用户\n`, "utf8");
    assert.equal(contextFor(loadPair(IR, irPath), irPath, briefPath).approvalState, "stale-brief");
  });

  it("lists what blocks a sign-off", () => {
    const { irPath, briefPath } = scratch();
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);
    const base = {
      machine: pair.machine,
      doc: pair.doc,
      brief: ctx.brief,
      analysis: ctx.analysis,
      diagnostics: pair.diagnostics.items,
      verifyFindings: [] as { severity: string; code: string; message: string }[],
      scenarios: [{ name: "adds", pass: true }],
    };
    assert.deepEqual(gateBlockers(base), []);
    assert.ok(
      gateBlockers({ ...base, scenarios: [{ name: "adds", pass: false }] }).some((b) => b.includes("验收场景失败")),
    );
    assert.ok(gateBlockers({ ...base, brief: null, analysis: analyzeGates(pair.doc, null) }).some((b) => b.includes("需求单")));
    assert.ok(
      gateBlockers({
        ...base,
        verifyFindings: [{ severity: "error", code: "NFE-402", message: "反例" }],
      }).some((b) => b.includes("反例")),
    );
  });

  it("keeps the approval file beside the brief", () => {
    const { irPath, briefPath } = scratch();
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);
    assert.equal(ctx.approvalFile.replace(/\\/g, "/"), join(briefPath, "..", "approval.json").replace(/\\/g, "/"));
  });
});

describe("review pack", () => {
  it("renders the sign-off page with requirement coverage and demo", async () => {
    const { irPath, briefPath, dir } = scratch();
    const pair = loadPair(IR, irPath);
    const ctx = contextFor(pair, irPath, briefPath);
    const outDir = join(dir, "review-out");
    const code = await runArtifactCommand(
      "review",
      pair.machine,
      { file: irPath, source: IR, diagnostics: pair.diagnostics, machine: pair.machine, doc: pair.doc, gate: ctx },
      { out: outDir, targets: [], depth: 2, instances: 1 },
    );
    assert.equal(code, 0);
    const md = readFileSync(join(outDir, "review", "review.md"), "utf8");
    assert.match(md, /REQ-01/);
    assert.match(md, /action add/);
    assert.match(md, /还没有人拍板/);
    assert.ok(existsSync(join(outDir, "web", "index.html")), "demo must exist before any approval");
    assert.ok(existsSync(join(outDir, "site", "index.html")));
    const payload = JSON.parse(readFileSync(join(outDir, "review", "review.json"), "utf8"));
    assert.equal(payload.gates.coverage.covered, 2);
    assert.ok(payload.coverage["REQ-01"].includes("action add"), JSON.stringify(payload.coverage));
  });
});
