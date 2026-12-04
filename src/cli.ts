import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CODES, DiagnosticBag, formatDiagnostic, type Diagnostic } from "./diagnostics.ts";
import { parse } from "./parser.ts";
import { checkDocument } from "./checker.ts";
import type * as A from "./ast.ts";
import { compileDocument, machineDigest, TOOLCHAIN_VERSION, type Machine } from "./machine/compile.ts";
import {
  buildGateContext,
  gateBlockers,
  makeApproval,
  slugOf,
  writeApproval,
  type GateContext,
} from "./gates.ts";
import * as vm from "./machine/vm.js";

interface Args {
  command: string;
  file: string | null;
  out: string;
  targets: string[];
  scenario: string | null;
  depth: number;
  instances: number;
  json: boolean;
  help: boolean;
  brief: string | null;
  by: string;
  note: string;
  skipGate: boolean;
}

const HELP = `nfe - MIRA IR toolchain (v${TOOLCHAIN_VERSION})

usage: node bin/nfe.mjs <command> <file.mira> [options]

commands
  check            parse + static checks + 需求追溯        (exit 1 on errors)
  machine          compile to machine JSON                (stdout or -o file)
  run              execute acceptance scenarios           (--scenario NAME)
  verify           bounded model check invariants         (--depth N --instances K)
  review           拍板反馈件：需求覆盖、模型摘要、反例、可点演示（人看这一页）
  approve          人工拍板：把结论写进 specs/<app>/approval.json，之后才允许生成代码
  docs             generate markdown docs + mermaid diagrams
  site             generate a single-page html spec viewer
  codegen          generate platform code                 (--target web,android,ios；需要已拍板)
  build            拍板后：check + verify + docs + site + codegen into one folder
  report           machine-readable summary for AI feedback loops (--json)

options
  -o, --out DIR    output directory (default build/<app>)
      --target     comma list of platforms to generate
      --scenario   run only one scenario
      --depth      verification depth bound (default 4)
      --instances  max entity instances explored (default 2)
      --json       machine readable output where supported
      --brief      指定需求单路径（默认 specs/<app>/brief.md）
      --by         拍板人（approve 用）
      --note       拍板说明
      --skip-gate  跳过拍板门径（只做实验，产物会带 NFE-506 警告）
`;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: "help",
    file: null,
    out: "",
    targets: [],
    scenario: null,
    depth: 4,
    instances: 2,
    json: false,
    help: false,
    brief: null,
    by: "",
    note: "",
    skipGate: false,
  };
  const rest = [...argv];
  if (rest.length && !rest[0].startsWith("-")) args.command = rest.shift()!;
  while (rest.length) {
    const a = rest.shift()!;
    switch (a) {
      case "--brief":
        args.brief = rest.shift() ?? null;
        break;
      case "--by":
        args.by = rest.shift() ?? "";
        break;
      case "--note":
        args.note = rest.shift() ?? "";
        break;
      case "--skip-gate":
        args.skipGate = true;
        break;
      case "-o":
      case "--out":
        args.out = rest.shift() ?? "";
        break;
      case "--target":
      case "--targets":
        args.targets = (rest.shift() ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        break;
      case "--scenario":
        args.scenario = rest.shift() ?? null;
        break;
      case "--depth":
        args.depth = Number(rest.shift());
        break;
      case "--instances":
        args.instances = Number(rest.shift());
        break;
      case "--json":
        args.json = true;
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      default:
        if (!a.startsWith("-") && !args.file) args.file = a;
        else console.log(`nfe: ignoring unknown option ${a}`);
    }
  }
  return args;
}

interface Loaded {
  source: string;
  file: string;
  diagnostics: DiagnosticBag;
  machine: Machine | null;
  doc: A.Document | null;
  gate: GateContext | null;
}

function load(file: string, briefPath?: string | null): Loaded | null {
  const abs = resolve(file);
  let source: string;
  try {
    source = readFileSync(abs, "utf8");
  } catch {
    console.log(`nfe: cannot read ${abs}`);
    return null;
  }
  const diagnostics = new DiagnosticBag();
  const doc = parse(source, abs, diagnostics);
  if (doc) checkDocument(doc, diagnostics);
  const machine = doc && !diagnostics.hasErrors() ? compileDocument(doc, source) : null;
  let gate: GateContext | null = null;
  if (doc && machine) {
    gate = buildGateContext(doc, machine, { irFile: abs, briefPath });
    for (const d of gate.diagnostics) diagnostics.add(d);
  }
  return { source, file: abs, diagnostics, machine, doc: doc ?? null, gate };
}

function reportDiagnostics(diagnostics: Diagnostic[]): void {
  if (!diagnostics.length) {
    console.log("  no diagnostics");
    return;
  }
  for (const d of diagnostics) console.log(formatDiagnostic(d));
}

export async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.help || args.command === "help" || (!args.file && args.command !== "help")) {
    console.log(HELP);
    process.exitCode = args.command === "help" ? 0 : 1;
    return;
  }
  const loaded = load(args.file!, args.brief);
  if (!loaded) {
    process.exitCode = 2;
    return;
  }
  const { diagnostics, machine } = loaded;

  switch (args.command) {
    case "check": {
      console.log(`nfe check ${loaded.file}`);
      reportDiagnostics(diagnostics.items);
      const errors = diagnostics.count("error");
      console.log(`  ${errors} error(s), ${diagnostics.count("warning")} warning(s), ${machine ? "compiled" : "not compiled"}`);
      if (machine) console.log(`  machine digest ${machineDigest(machine)}`.slice(0, 60) + "...");
      process.exitCode = errors ? 1 : 0;
      return;
    }
    case "machine": {
      if (!machine) {
        reportDiagnostics(diagnostics.items);
        process.exitCode = 1;
        return;
      }
      const text = JSON.stringify(machine, null, 2);
      if (args.out) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        mkdirSync(dirnameOf(args.out), { recursive: true });
        writeFileSync(args.out, text, "utf8");
        console.log(`  wrote ${args.out}`);
      } else {
        console.log(text);
      }
      return;
    }
    case "run": {
      if (!machine) {
        reportDiagnostics(diagnostics.items);
        process.exitCode = 1;
        return;
      }
      const wanted = machine.scenarios.filter((s: any) => !args.scenario || s.name === args.scenario);
      if (!wanted.length) console.log("  no scenarios matched");
      let failed = 0;
      for (const sc of wanted) {
        const result = vm.runScenario(machine, sc as never);
        const ok = result.pass;
        if (!ok) failed++;
        console.log(`  ${ok ? "PASS" : "FAIL"} scenario ${sc.name}`);
        if (result.error) console.log(`        ${result.error}`);
        result.checks.forEach((c: any, i: number) => {
          if (!c.ok) console.log(`        then #${i + 1} is ${c.detail}`);
        });
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case "verify": {
      const { verify } = await import("./verify.ts");
      const { runVerifyReport } = await import("./report.ts");
      if (!machine) {
        reportDiagnostics(diagnostics.items);
        process.exitCode = 1;
        return;
      }
      const result = verify(machine as never, { depth: args.depth, instances: args.instances });
      runVerifyReport(result, { json: args.json });
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    case "docs":
    case "site":
    case "review":
    case "codegen":
    case "build": {
      const { runArtifactCommand } = await import("./artifacts.ts");
      const code = await runArtifactCommand(args.command, machine, loaded, args);
      if (!machine) reportDiagnostics(diagnostics.items);
      process.exitCode = code;
      return;
    }
    case "approve": {
      const { verify } = await import("./verify.ts");
      if (!machine || !loaded.doc || !loaded.gate) {
        reportDiagnostics(diagnostics.items);
        console.log(`  ${CODES.APPROVAL_BLOCKED} IR 还没编译过，谈不上拍板`);
        process.exitCode = 1;
        return;
      }
      if (!args.by.trim()) {
        console.log('  nfe approve 需要 --by "拍板人"，这份记录代表谁的结论');
        process.exitCode = 1;
        return;
      }
      const verification = verify(machine as never, { depth: args.depth, instances: args.instances });
      const scenarios = machine.scenarios.map((sc: any) => ({
        name: sc.name,
        pass: vm.runScenario(machine, sc as never).pass,
      }));
      const blockers = gateBlockers({
        machine,
        doc: loaded.doc,
        brief: loaded.gate.brief,
        analysis: loaded.gate.analysis,
        diagnostics: diagnostics.items,
        verifyFindings: verification.findings,
        scenarios,
      });
      console.log(`nfe approve ${loaded.file}`);
      if (blockers.length) {
        console.log(`  ${CODES.APPROVAL_BLOCKED} 这些先解决，再来拍板：`);
        for (const blocker of blockers) console.log(`    - ${blocker}`);
        console.log("  （跑 nfe review 看完整反馈件）");
        process.exitCode = 1;
        return;
      }
      const approval = makeApproval({
        machine,
        brief: loaded.gate.brief,
        by: args.by.trim(),
        note: args.note,
        depth: args.depth,
        instances: args.instances,
        findings: verification.findings.filter((f) => f.severity === "error").length,
        statesExplored: verification.coverage.statesExplored,
        scenarios,
      });
      writeApproval(loaded.gate.approvalFile, approval);
      const shortDigest = (d: string) => d.slice("sha256:".length, "sha256:".length + 12);
      console.log(`  拍板人 ${approval.approvedBy}${approval.note ? ` · ${approval.note}` : ""} @ ${approval.approvedAt}`);
      console.log(`  IR 指纹 ${shortDigest(approval.irDigest)} 需求单 ${(approval.briefDigest ?? "").slice("sha256:".length, "sha256:".length + 12) || "无"}`);
      console.log(`  -> ${loaded.gate.approvalFile}`);
      console.log(`  平台代码可以生成了：node bin/nfe.mjs build ${args.file} -o build/${slugOf(args.file!)}`);
      return;
    }
    case "report": {
      const { runReport } = await import("./report.ts");
      runReport(machine, diagnostics.items, { json: args.json }, loaded.gate?.payload ?? null);
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

function dirnameOf(p: string): string {
  const i = p.replace(/\\/g, "/").lastIndexOf("/");
  return i > 0 ? p.slice(0, i) : ".";
}
