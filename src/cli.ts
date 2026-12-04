import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DiagnosticBag, formatDiagnostic, type Diagnostic } from "./diagnostics.ts";
import { parse } from "./parser.ts";
import { checkDocument } from "./checker.ts";
import { compileDocument, machineDigest, TOOLCHAIN_VERSION, type Machine } from "./machine/compile.ts";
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
}

const HELP = `nfe - MIRA IR toolchain (v${TOOLCHAIN_VERSION})

usage: node bin/nfe.mjs <command> <file.mira> [options]

commands
  check            parse + static checks                 (exit 1 on errors)
  machine          compile to machine JSON                (stdout or -o file)
  run              execute acceptance scenarios           (--scenario NAME)
  verify           bounded model check invariants         (--depth N --instances K)
  docs             generate markdown docs + mermaid diagrams
  site             generate a single-page html spec viewer
  codegen          generate platform code                 (--target web,android,ios)
  build            check + verify + docs + site + codegen into one folder
  report           machine-readable summary for AI feedback loops (--json)

options
  -o, --out DIR    output directory (default build/<app>)
      --target     comma list of platforms to generate
      --scenario   run only one scenario
      --depth      verification depth bound (default 4)
      --instances  max entity instances explored (default 2)
      --json       machine readable output where supported
`;

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "help", file: null, out: "", targets: [], scenario: null, depth: 4, instances: 2, json: false, help: false };
  const rest = [...argv];
  if (rest.length && !rest[0].startsWith("-")) args.command = rest.shift()!;
  while (rest.length) {
    const a = rest.shift()!;
    switch (a) {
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
}

function load(file: string): Loaded | null {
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
  return { source, file: abs, diagnostics, machine };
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
  const loaded = load(args.file!);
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
    case "codegen":
    case "build": {
      const { runArtifactCommand } = await import("./artifacts.ts");
      const code = await runArtifactCommand(args.command, machine, loaded, args);
      if (!machine) reportDiagnostics(diagnostics.items);
      process.exitCode = code;
      return;
    }
    case "report": {
      const { runReport } = await import("./report.ts");
      runReport(machine, diagnostics.items, { json: args.json });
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
